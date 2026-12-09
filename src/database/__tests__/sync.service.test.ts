/**
 * Tests unitarios para src/database/sync.service.ts
 *
 * Verifica la lógica de sincronización de operaciones pendientes:
 * whitelist de entidades/operaciones, reintentos máximos, y manejo de handlers.
 */

import { AxiosError, AxiosHeaders } from "axios";
import { syncPendingOperations, MAX_RETRIES } from "../sync.service";
import {
  getPendingOperations,
  deletePendingOperation,
  incrementRetryCount,
  markOperationFailed,
  markEntitySynced,
} from "../local.repository";
import * as transactionsApi from "@/api/transactions.api";
import * as bankingApi from "@/api/banking.api";
import * as objectivesApi from "@/api/objectives.api";

jest.mock("@/api/transactions.api");
jest.mock("@/api/banking.api");
jest.mock("@/api/objectives.api");
jest.mock("../local.repository", () => ({
  getPendingOperations: jest.fn(),
  deletePendingOperation: jest.fn(),
  incrementRetryCount: jest.fn(),
  markOperationFailed: jest.fn(),
  markEntitySynced: jest.fn(),
}));

const mockGetPending = getPendingOperations as jest.Mock;
const mockDelete = deletePendingOperation as jest.Mock;
const mockIncRetry = incrementRetryCount as jest.Mock;
const mockMarkSynced = markEntitySynced as jest.Mock;
const mockMarkFailed = markOperationFailed as jest.Mock;
const mockCreateTransaction = transactionsApi.createTransaction as jest.Mock;
const mockCreateBankAccount = bankingApi.createBankAccount as jest.Mock;
const mockCreateObjective = objectivesApi.createObjective as jest.Mock;

beforeEach(() => {
  jest.clearAllMocks();
  mockDelete.mockResolvedValue(undefined);
  mockIncRetry.mockResolvedValue(undefined);
  mockMarkSynced.mockResolvedValue(undefined);
  mockMarkFailed.mockResolvedValue(undefined);
});

// ─── syncPendingOperations ────────────────────────────────────────────────────

describe("syncPendingOperations", () => {
  it("sincroniza una transacción pendiente y retorna synced=1", async () => {
    mockGetPending.mockResolvedValueOnce([
      {
        id: 1,
        entity: "transactions",
        operation: "CREATE",
        localId: "local_abc",
        retryCount: 0,
        payload: {
          userId: 1,
          localId: "local_abc",
          type: "EXPENSE",
          amount: 100,
          currency: "COP",
          transaction_date: "2024-01-01",
        },
      },
    ]);
    mockCreateTransaction.mockResolvedValueOnce({ id: 10 });

    const result = await syncPendingOperations();

    expect(result.synced).toBe(1);
    expect(result.failed).toBe(0);
    expect(mockMarkSynced).toHaveBeenCalledWith(
      "transactions",
      "local_abc",
      10,
    );
    expect(mockDelete).toHaveBeenCalledWith(1);
  });

  it("tras sincronizar una cuenta, las operaciones siguientes usan su id de servidor", async () => {
    const accountOp = {
      id: 1,
      entity: "bank_accounts",
      operation: "CREATE",
      localId: "local_acc",
      retryCount: 0,
      payload: { userId: 1, bank_name: "B", account_type: "ahorros", account_number: "1234567890", balance: 0 },
    };
    const txOp = {
      id: 2,
      entity: "transactions",
      operation: "CREATE",
      localId: "local_tx",
      retryCount: 0,
      payload: { userId: 1, type: "expense", amount: 5, account_id: -123, transaction_date: "2024-01-01" },
    };
    // 1ª lectura: cola con el id local. 2ª (tras marcar la cuenta): markEntitySynced
    // ya remapeó la cola en SQLite, así que la transacción trae el id del servidor.
    mockGetPending
      .mockResolvedValueOnce([{ ...accountOp }, { ...txOp }])
      .mockResolvedValueOnce([accountOp, { ...txOp, payload: { ...txOp.payload, account_id: 500 } }]);
    mockCreateBankAccount.mockResolvedValueOnce({ id: 500 });
    mockCreateTransaction.mockResolvedValueOnce({ id: 10 });

    const result = await syncPendingOperations();

    expect(result.synced).toBe(2);
    expect(mockCreateTransaction).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ account_id: 500 }),
      "local_tx",
    );
  });

  it("manda el mismo localId como clave de idempotencia en cada reintento de una operación", async () => {
    const op = {
      id: 2,
      entity: "bank_accounts",
      operation: "CREATE",
      localId: "local_retry",
      retryCount: 0,
      payload: { userId: 1, localId: "local_retry", bank_name: "Banco" },
    };
    mockGetPending.mockResolvedValueOnce([{ ...op }]);
    mockCreateBankAccount.mockRejectedValueOnce(new Error("API error"));

    const first = await syncPendingOperations();
    expect(first.failed).toBe(1);

    mockGetPending.mockResolvedValueOnce([{ ...op, retryCount: 1 }]);
    mockCreateBankAccount.mockResolvedValueOnce({ id: 600 });

    const second = await syncPendingOperations();
    expect(second.synced).toBe(1);

    expect(mockCreateBankAccount).toHaveBeenCalledTimes(2);
    expect(mockCreateBankAccount.mock.calls[0][2]).toBe("local_retry");
    expect(mockCreateBankAccount.mock.calls[1][2]).toBe("local_retry");
  });

  it("una respuesta de 'ya procesado' (replay de idempotencia) se trata como creación exitosa normal", async () => {
    // El backend detectó el header Idempotency-Key y devolvió el recurso ya
    // creado en un intento anterior; para sync.service es el mismo camino de
    // éxito de siempre (RF-12), no hay rama de código distinta que probar.
    mockGetPending.mockResolvedValueOnce([
      {
        id: 4,
        entity: "financial_objectives",
        operation: "CREATE",
        localId: "local_replay",
        retryCount: 0,
        payload: {
          userId: 1,
          localId: "local_replay",
          name: "Vacaciones",
          target_amount: 5000,
          current_amount: 0,
        },
      },
    ]);
    mockCreateObjective.mockResolvedValueOnce({
      id: 20,
      name: "Vacaciones",
      target_amount: 5000,
      current_amount: 0,
      created_at: "2024-01-01T00:00:00Z",
    });

    const result = await syncPendingOperations();

    expect(result.synced).toBe(1);
    expect(mockMarkSynced).toHaveBeenCalledWith(
      "financial_objectives",
      "local_replay",
      20,
    );
    expect(mockDelete).toHaveBeenCalledWith(4);
  });

  it("UPDATE y DELETE no mandan el localId como idempotencia (solo CREATE)", async () => {
    mockGetPending.mockResolvedValueOnce([
      {
        id: 9,
        entity: "transactions",
        operation: "UPDATE",
        localId: "40",
        retryCount: 0,
        payload: { userId: 1, id: 40, amount: 3 },
      },
    ]);
    (transactionsApi.updateTransaction as jest.Mock).mockResolvedValueOnce({ id: 40 });

    await syncPendingOperations();

    expect(transactionsApi.updateTransaction).toHaveBeenCalledWith(1, 40, { amount: 3 });

    mockGetPending.mockResolvedValueOnce([
      {
        id: 10,
        entity: "bank_accounts",
        operation: "DELETE",
        localId: "41",
        retryCount: 0,
        payload: { userId: 1, id: 41 },
      },
    ]);
    (bankingApi.deleteBankAccount as jest.Mock).mockResolvedValueOnce(undefined);

    await syncPendingOperations();

    expect(bankingApi.deleteBankAccount).toHaveBeenCalledWith(1, 41);
  });

  it("omite entidades que no están en la whitelist y las elimina", async () => {
    mockGetPending.mockResolvedValueOnce([
      {
        id: 99,
        entity: "malicious_entity",
        operation: "CREATE",
        localId: "local_x",
        retryCount: 0,
        payload: {},
      },
    ]);

    const result = await syncPendingOperations();

    expect(mockDelete).toHaveBeenCalledWith(99);
    expect(result.synced).toBe(0);
  });

  it("omite operaciones no permitidas (DELETE no implementado) y las elimina", async () => {
    mockGetPending.mockResolvedValueOnce([
      {
        id: 50,
        entity: "transactions",
        operation: "PATCH", // operación no en whitelist
        localId: "local_y",
        retryCount: 0,
        payload: {},
      },
    ]);

    await syncPendingOperations();

    expect(mockDelete).toHaveBeenCalledWith(50);
  });

  it("omite operaciones que superaron MAX_RETRIES sin eliminarlas", async () => {
    mockGetPending.mockResolvedValueOnce([
      {
        id: 5,
        entity: "transactions",
        operation: "CREATE",
        localId: "local_z",
        retryCount: 3, // MAX_RETRIES = 3
        payload: {},
      },
    ]);

    const result = await syncPendingOperations();

    expect(result.skipped).toBe(1);
    expect(mockDelete).not.toHaveBeenCalled();
  });

  it("incrementa retryCount y no elimina si el API falla", async () => {
    mockGetPending.mockResolvedValueOnce([
      {
        id: 2,
        entity: "bank_accounts",
        operation: "CREATE",
        localId: "local_ba",
        retryCount: 0,
        payload: {
          userId: 1,
          localId: "local_ba",
          name: "Mi cuenta",
          bank_name: "Banco",
          account_type: "SAVINGS",
          balance: 0,
          currency: "COP",
        },
      },
    ]);
    mockCreateBankAccount.mockRejectedValueOnce(new Error("API error"));

    const result = await syncPendingOperations();

    expect(result.failed).toBe(1);
    expect(mockIncRetry).toHaveBeenCalledWith(2);
    expect(mockDelete).not.toHaveBeenCalled();
  });

  describe("rechazo 4xx vs fallo transitorio", () => {
    const op = {
      id: 7,
      entity: "bank_accounts",
      operation: "CREATE",
      localId: "-4",
      retryCount: 0,
      lastError: null,
      payload: { userId: 1, localId: "-4", bank_name: "X" },
    };
    const httpError = (status: number, data: unknown) =>
      new AxiosError(`status ${status}`, "ERR_BAD_REQUEST", undefined, null, {
        status,
        statusText: "",
        data,
        headers: {},
        config: { headers: new AxiosHeaders() },
      });

    it("un 4xx marca la operación como fallida con su motivo, sin borrarla ni sumar reintento", async () => {
      mockGetPending.mockResolvedValueOnce([{ ...op }]);
      mockCreateBankAccount.mockRejectedValueOnce(
        httpError(422, { status: 422, message: "Cuenta duplicada", timestamp: "t" }),
      );

      const result = await syncPendingOperations();

      expect(mockMarkFailed).toHaveBeenCalledWith(7, "Cuenta duplicada", MAX_RETRIES);
      expect(mockIncRetry).not.toHaveBeenCalled();
      expect(mockDelete).not.toHaveBeenCalled();
      expect(result.failed).toBe(1);
    });

    it("sin message del API usa un motivo con el código HTTP", async () => {
      mockGetPending.mockResolvedValueOnce([{ ...op }]);
      mockCreateBankAccount.mockRejectedValueOnce(httpError(404, { status: 404, timestamp: "t" }));

      await syncPendingOperations();

      expect(mockMarkFailed).toHaveBeenCalledWith(7, expect.stringContaining("404"), MAX_RETRIES);
    });

    it.each([
      ["red", new AxiosError("Network Error", "ERR_NETWORK")],
      ["5xx", httpError(503, "unavailable")],
    ])("%s cuenta un reintento y no marca fallo permanente", async (_label, err) => {
      mockGetPending.mockResolvedValueOnce([{ ...op }]);
      mockCreateBankAccount.mockRejectedValueOnce(err);

      await syncPendingOperations();

      expect(mockIncRetry).toHaveBeenCalledWith(7);
      expect(mockMarkFailed).not.toHaveBeenCalled();
    });

    // Un 403 de Cloud Armor (cuerpo que no es JSON del API) depende de la red,
    // no de la operación: queda pendiente con sus reintentos intactos.
    it("un 403 de Cloud Armor deja la operación pendiente, sin gastar reintentos", async () => {
      mockGetPending.mockResolvedValueOnce([{ ...op }]);
      mockCreateBankAccount.mockRejectedValueOnce(httpError(403, "<html>403</html>"));

      const result = await syncPendingOperations();

      expect(mockMarkFailed).not.toHaveBeenCalled();
      expect(mockIncRetry).not.toHaveBeenCalled();
      expect(mockDelete).not.toHaveBeenCalled();
      expect(result.failed).toBe(1);
    });

    it("corta el ciclo tras el primer bloqueo y una corrida posterior sincroniza todo", async () => {
      const op2 = { ...op, id: 8, localId: "local_def" };
      mockGetPending.mockResolvedValueOnce([{ ...op }, { ...op2 }]);
      mockCreateBankAccount.mockRejectedValueOnce(httpError(403, "<html>403</html>"));

      const blocked = await syncPendingOperations();

      expect(mockCreateBankAccount).toHaveBeenCalledTimes(1);
      expect(blocked).toEqual({ synced: 0, failed: 1, skipped: 0 });
      expect(mockMarkFailed).not.toHaveBeenCalled();
      expect(mockIncRetry).not.toHaveBeenCalled();

      mockGetPending.mockResolvedValueOnce([{ ...op }, { ...op2 }]);
      mockCreateBankAccount.mockResolvedValue({ id: 501 });

      const allowed = await syncPendingOperations();

      expect(allowed).toEqual({ synced: 2, failed: 0, skipped: 0 });
      expect(mockDelete).toHaveBeenCalledWith(7);
      expect(mockDelete).toHaveBeenCalledWith(8);
    });

    it("un 400 real del servidor sigue atascando la operación", async () => {
      mockGetPending.mockResolvedValueOnce([{ ...op }]);
      mockCreateBankAccount.mockRejectedValueOnce(
        httpError(400, { status: 400, message: "Datos inválidos", timestamp: "t" }),
      );

      await syncPendingOperations();

      expect(mockMarkFailed).toHaveBeenCalledWith(7, "Datos inválidos", MAX_RETRIES);
    });

    // Un 403 con cuerpo JSON sí viene del API (permisos/rol), no de Cloud Armor.
    it("un 403 con cuerpo JSON del API se trata como rechazo del servidor", async () => {
      mockGetPending.mockResolvedValueOnce([{ ...op }]);
      mockCreateBankAccount.mockRejectedValueOnce(
        httpError(403, { status: 403, message: "Sin permiso", timestamp: "t" }),
      );

      await syncPendingOperations();

      expect(mockMarkFailed).toHaveBeenCalledWith(7, "Sin permiso", MAX_RETRIES);
      expect(mockIncRetry).not.toHaveBeenCalled();
    });
  });

  describe("referencias a ids locales (padre creado offline)", () => {
    const accountOp = {
      id: 1,
      entity: "bank_accounts",
      operation: "CREATE",
      localId: "-5",
      retryCount: 0,
      lastError: null,
      payload: { userId: 1, localId: "-5", bank_name: "B" },
    };
    const txOp = {
      id: 2,
      entity: "transactions",
      operation: "CREATE",
      localId: "-9",
      retryCount: 0,
      lastError: null,
      payload: { userId: 1, type: "expense", amount: 5, account_id: -5 },
    };

    it("si el CREATE del padre falla transitoriamente, la hija no se envía ni suma reintento", async () => {
      mockGetPending.mockResolvedValueOnce([{ ...accountOp }, { ...txOp }]);
      mockCreateBankAccount.mockRejectedValueOnce(new AxiosError("Network Error", "ERR_NETWORK"));

      const result = await syncPendingOperations();

      expect(mockCreateTransaction).not.toHaveBeenCalled();
      expect(mockIncRetry).toHaveBeenCalledTimes(1);
      expect(mockIncRetry).toHaveBeenCalledWith(1);
      expect(mockMarkFailed).not.toHaveBeenCalled();
      expect(result).toEqual({ synced: 0, failed: 1, skipped: 0 });
    });

    it("si el servidor rechaza al padre (4xx), la hija queda atascada en la misma corrida", async () => {
      mockGetPending.mockResolvedValueOnce([{ ...accountOp }, { ...txOp }]);
      mockCreateBankAccount.mockRejectedValueOnce(
        new AxiosError("status 422", "ERR_BAD_REQUEST", undefined, null, {
          status: 422,
          statusText: "",
          data: { status: 422, message: "Cuenta duplicada", timestamp: "t" },
          headers: {},
          config: { headers: new AxiosHeaders() },
        }),
      );

      await syncPendingOperations();

      expect(mockMarkFailed).toHaveBeenCalledWith(1, "Cuenta duplicada", MAX_RETRIES);
      expect(mockMarkFailed).toHaveBeenCalledWith(2, expect.stringMatching(/no se sincroniz/), MAX_RETRIES);
      expect(mockCreateTransaction).not.toHaveBeenCalled();
    });

    it("un CREATE ya sincronizado en esta corrida no cuenta como padre activo de otra hija huérfana", async () => {
      const orphan = { ...txOp, id: 3, payload: { ...txOp.payload, account_id: -77 } };
      mockGetPending.mockResolvedValueOnce([{ ...accountOp }, orphan]);
      mockGetPending.mockResolvedValueOnce([{ ...accountOp }, orphan]);
      mockCreateBankAccount.mockResolvedValueOnce({ id: 500 });

      await syncPendingOperations();

      expect(mockMarkFailed).toHaveBeenCalledWith(3, expect.stringMatching(/no se sincroniz/), MAX_RETRIES);
    });

    it("si ya no hay un CREATE activo del padre, la hija queda atascada con motivo", async () => {
      mockGetPending.mockResolvedValueOnce([{ ...txOp }]);

      await syncPendingOperations();

      expect(mockCreateTransaction).not.toHaveBeenCalled();
      expect(mockMarkFailed).toHaveBeenCalledWith(2, expect.stringMatching(/no se sincroniz/), MAX_RETRIES);
    });
  });

  describe("404: el registro ya no existe en el servidor", () => {
    const notFound = () =>
      new AxiosError("status 404", "ERR_BAD_REQUEST", undefined, null, {
        status: 404,
        statusText: "",
        data: { status: 404, message: "Not found", timestamp: "t" },
        headers: {},
        config: { headers: new AxiosHeaders() },
      });

    it("un DELETE con 404 se da por sincronizado", async () => {
      mockGetPending.mockResolvedValueOnce([
        { id: 8, entity: "transactions", operation: "DELETE", localId: "40", retryCount: 0, lastError: null, payload: { userId: 1, id: 40 } },
      ]);
      (transactionsApi.deleteTransaction as jest.Mock).mockRejectedValueOnce(notFound());

      const result = await syncPendingOperations();

      expect(mockDelete).toHaveBeenCalledWith(8);
      expect(mockMarkFailed).not.toHaveBeenCalled();
      expect(result.synced).toBe(1);
    });

    it("un UPDATE con 404 queda atascado con un motivo claro para descartarlo", async () => {
      mockGetPending.mockResolvedValueOnce([
        { id: 9, entity: "transactions", operation: "UPDATE", localId: "40", retryCount: 0, lastError: null, payload: { userId: 1, id: 40, amount: 3 } },
      ]);
      (transactionsApi.updateTransaction as jest.Mock).mockRejectedValueOnce(notFound());

      await syncPendingOperations();

      expect(mockMarkFailed).toHaveBeenCalledWith(9, expect.stringMatching(/ya no existe/i), MAX_RETRIES);
      expect(mockDelete).not.toHaveBeenCalled();
    });

    it("un UPDATE con 404 sin cuerpo JSON mantiene el texto 'ya no existe'", async () => {
      mockGetPending.mockResolvedValueOnce([
        { id: 9, entity: "transactions", operation: "UPDATE", localId: "40", retryCount: 0, lastError: null, payload: { userId: 1, id: 40, amount: 3 } },
      ]);
      (transactionsApi.updateTransaction as jest.Mock).mockRejectedValueOnce(
        new AxiosError("status 404", "ERR_BAD_REQUEST", undefined, null, {
          status: 404,
          statusText: "",
          data: "",
          headers: {},
          config: { headers: new AxiosHeaders() },
        }),
      );

      await syncPendingOperations();

      expect(mockMarkFailed).toHaveBeenCalledWith(9, expect.stringMatching(/ya no existe/i), MAX_RETRIES);
    });

    it("un UPDATE con 404 por category_id muestra el mensaje del API, no 'ya no existe'", async () => {
      mockGetPending.mockResolvedValueOnce([
        { id: 9, entity: "transactions", operation: "UPDATE", localId: "40", retryCount: 0, lastError: null, payload: { userId: 1, id: 40, category_id: 77 } },
      ]);
      (transactionsApi.updateTransaction as jest.Mock).mockRejectedValueOnce(
        new AxiosError("status 404", "ERR_BAD_REQUEST", undefined, null, {
          status: 404,
          statusText: "",
          data: { status: 404, message: "La categoría no existe o está inactiva", timestamp: "t" },
          headers: {},
          config: { headers: new AxiosHeaders() },
        }),
      );

      await syncPendingOperations();

      expect(mockMarkFailed).toHaveBeenCalledWith(9, "La categoría no existe o está inactiva", MAX_RETRIES);
    });
  });

  it("retorna { synced: 0, failed: 0, skipped: 0 } si no hay operaciones", async () => {
    mockGetPending.mockResolvedValueOnce([]);

    const result = await syncPendingOperations();

    expect(result).toEqual({ synced: 0, failed: 0, skipped: 0 });
  });

  it("sincroniza un objetivo financiero", async () => {
    mockGetPending.mockResolvedValueOnce([
      {
        id: 3,
        entity: "financial_objectives",
        operation: "CREATE",
        localId: "local_obj",
        retryCount: 0,
        payload: {
          userId: 1,
          localId: "local_obj",
          name: "Vacaciones",
          target_amount: 5000,
          current_amount: 0,
        },
      },
    ]);
    mockCreateObjective.mockResolvedValueOnce({ id: 20 });

    const result = await syncPendingOperations();

    expect(result.synced).toBe(1);
    expect(mockMarkSynced).toHaveBeenCalledWith(
      "financial_objectives",
      "local_obj",
      20,
    );
  });
});
