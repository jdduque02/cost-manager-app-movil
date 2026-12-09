import type * as SQLite from "expo-sqlite";
import { getDatabase } from "./database.service";
import {
  CORRUPT_PAYLOAD_REASON,
  MAX_RETRIES,
  parsePayload,
  remapReferences,
} from "./local-refs";
import {
  cacheUserProfileSecurely,
  getSecurelyCachedUserProfile,
  clearSecurelyCachedUserProfile,
} from "./secure-user-cache";
import type { UserResponse } from "@/types/user.types";
import type {
  TransactionRecordResponse,
  CreateTransactionRecordDto,
  UpdateTransactionRecordDto,
} from "@/types/transaction.types";
import type {
  BankAccountResponse,
  CreateBankAccountDto,
  UpdateBankAccountDto,
  FinancialAssetResponse,
  FinancialLiabilityResponse,
} from "@/types/banking.types";
import type {
  FinancialObjectiveResponse,
  CreateFinancialObjectiveDto,
  UpdateFinancialObjectiveDto,
} from "@/types/objective.types";
import type {
  CategoryResponse,
  SubcategoryResponse,
} from "@/types/catalog.types";
import type {
  EmpresaResponse,
  CreateEmpresaDto,
} from "@/types/empresa.types";
import type { RecurringTransaction } from "@/types/recurring.types";

// ─── Modo invitado (offline sin login) ───────────────────────────────────────
//
// Un usuario que nunca ha iniciado sesión puede usar la app 100% localmente.
// Sus filas se guardan con este `user_id` local reservado (nunca lo asigna el
// backend real, que usa autoincrement positivo) en vez de `null`, para poder
// reusar sin cambios todas las queries `getLocal*(userId)` / `createLocal*`
// existentes. Cuando el invitado se registra o inicia sesión con una cuenta
// real, `migrateGuestDataToUser` remapea estas filas (y los payloads de
// `pending_operations`) al `user_id` real recién obtenido.
export const GUEST_USER_ID = -1;

/**
 * Reasigna todos los datos creados en modo invitado (user_id = GUEST_USER_ID)
 * al usuario real recién autenticado. Se llama una sola vez, justo después de
 * un login/registro exitoso cuando la sesión anterior era de invitado.
 *
 * Cubre tanto las tablas de datos (para que el usuario vea sus registros bajo
 * su cuenta real) como los payloads JSON de `pending_operations` (para que al
 * sincronizar se le asignen al backend con el `user_id` correcto en vez del
 * sentinel local, que el servidor rechazaría).
 */
export async function migrateGuestDataToUser(newUserId: number): Promise<void> {
  if (!Number.isInteger(newUserId) || newUserId <= 0) return;
  const db = await getDatabase();
  const GUEST_OWNED_TABLES = [
    "transactions",
    "bank_accounts",
    "financial_objectives",
    "companies",
    "financial_assets",
    "financial_liabilities",
    "subcategories",
    "objective_payments",
  ] as const;

  await db.withTransactionAsync(async () => {
    for (const table of GUEST_OWNED_TABLES) {
      // Nombres de tabla vienen de la lista fija de arriba, no de input
      // externo — interpolarlos en el DDL no abre una inyección SQL.
      await db.runAsync(`UPDATE ${table} SET user_id = ? WHERE user_id = ?`, [
        newUserId,
        GUEST_USER_ID,
      ]);
    }

    const pending = await db.getAllAsync<{ id: number; payload: string }>(
      "SELECT id, payload FROM pending_operations",
    );
    for (const row of pending) {
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(row.payload);
      } catch {
        continue;
      }
      if (payload.userId === GUEST_USER_ID) {
        payload.userId = newUserId;
        await db.runAsync("UPDATE pending_operations SET payload = ? WHERE id = ?", [
          JSON.stringify(payload),
          row.id,
        ]);
      }
    }
  });
}

/**
 * Borra TODOS los datos creados en modo invitado (user_id = GUEST_USER_ID):
 * tanto las filas de las tablas de datos como las operaciones pendientes de
 * `pending_operations` cuyo payload apunte al usuario invitado. Se llama al
 * salir de la sesión (logout) o cuando ésta expira, para que los datos del
 * invitado anterior no queden huérfanos para el siguiente usuario del
 * dispositivo. Contraparte de `migrateGuestDataToUser`: ahí se reasignan los
 * datos al usuario real, aquí se descartan para siempre.
 */
export async function wipeGuestData(): Promise<void> {
  const db = await getDatabase();
  const GUEST_OWNED_TABLES = [
    "transactions",
    "bank_accounts",
    "financial_objectives",
    "companies",
    "financial_assets",
    "financial_liabilities",
    "subcategories",
    "objective_payments",
  ] as const;

  await db.withTransactionAsync(async () => {
    for (const table of GUEST_OWNED_TABLES) {
      // Nombres de tabla vienen de la lista fija de arriba, no de input
      // externo — interpolarlos en el DDL no abre una inyección SQL.
      await db.runAsync(`DELETE FROM ${table} WHERE user_id = ?`, [
        GUEST_USER_ID,
      ]);
    }

    // Las operaciones sin sincronizar del invitado nunca podrán enviarse al
    // servidor (un user_id = -1 sería rechazado) — borrarlas junto con los
    // datos evita que un rest-encolado futuro apunte a filas inexistentes.
    const pending = await db.getAllAsync<{ id: number; payload: string }>(
      "SELECT id, payload FROM pending_operations",
    );
    for (const row of pending) {
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(row.payload);
      } catch {
        continue;
      }
      if (payload.userId === GUEST_USER_ID) {
        await db.runAsync("DELETE FROM pending_operations WHERE id = ?", [
          row.id,
        ]);
      }
    }
  });
}

/**
 * Borra los datos de cualquier usuario y toda la cola `pending_operations`.
 * De `categories` borra SOLO las propias del usuario (`is_system = 0`), que no
 * pueden sobrevivir al cambio de cuenta; el catálogo de sistema es global y se
 * conserva (referencia FK compartida y fallback offline).
 * OJO: descarta operaciones sin sincronizar — llamar solo cuando ya no
 * haya nada que enviar (p. ej. tras sincronizar al cerrar sesión).
 */
export async function wipeLocalUserData(): Promise<void> {
  const db = await getDatabase();
  const USER_TABLES = [
    "transactions",
    "bank_accounts",
    "financial_objectives",
    "companies",
    "financial_assets",
    "financial_liabilities",
    "subcategories",
    "objective_payments",
    "recurring_transactions",
    "pending_operations",
  ] as const;

  await db.withTransactionAsync(async () => {
    // Lista fija de arriba, no input externo: interpolar el nombre es seguro.
    for (const table of USER_TABLES) await db.runAsync(`DELETE FROM ${table}`);
    // Después de `transactions`/`subcategories` (la referencian por FK).
    await db.runAsync("DELETE FROM categories WHERE is_system = 0");
  });
}

/**
 * Descarta las categorías PROPIAS del usuario (`is_system = 0`) al cerrar sesión /
 * expirar la sesión, SIN tocar la cola `pending_operations` ni las filas del
 * usuario (siguen sin sincronizar). Las de sistema son catálogo global: se
 * conservan activas para el invitado y para el siguiente login offline.
 * Las propias aún referenciadas por una fila local no se pueden borrar (FK):
 * quedan inactivas y `getLocalCategories` no las devuelve; el próximo login las
 * reactiva o elimina con el snapshot del servidor.
 */
export async function clearLocalCategories(): Promise<void> {
  const db = await getDatabase();
  await dropCategoriesNotIn(db, [], true);
}

// ─── Utilidad ───────────────────────────────────────────────────────────────

/**
 * Genera un ID local temporal (solo para hacer match con la fila real una vez
 * que el servidor asigna su id — no es un secreto ni un token, así que no
 * necesita ser criptográficamente seguro). No usa `crypto.getRandomValues`:
 * Hermes/React Native no expone `crypto` como global sin un polyfill nativo
 * (`expo-crypto` / `react-native-get-random-values`) que este proyecto no
 * tiene instalado — llamarlo tronaba con "Property 'crypto' doesn't exist"
 * en cualquier creación offline (transacciones, cuentas, objetivos).
 */
export function generateLocalId(): string {
  const rand = () => Math.floor(Math.random() * 0xffffffff).toString(16).padStart(8, "0");
  return `local_${Date.now().toString(16)}${rand()}${rand()}`;
}

/**
 * Id local para una fila creada offline: siempre negativo y decreciente, así
 * nunca choca con un id positivo del servidor (`INSERT OR REPLACE` de un fetch
 * no pisa filas pendientes). Se basa en el reloj para no reutilizar el id de
 * una fila borrada que aún referencie algún payload pendiente.
 * Llamar dentro de la misma transacción que el INSERT.
 */
async function nextLocalRowId(db: SQLite.SQLiteDatabase, table: string): Promise<number> {
  // `table` viene de los 4 creadores de abajo (literales), no de input externo.
  const row = await db.getFirstAsync<{ m: number | null }>(`SELECT MIN(id) AS m FROM ${table}`);
  return Math.min(-Date.now(), (row?.m ?? 0) - 1);
}

function now(): string {
  return new Date().toISOString();
}

/**
 * Convierte `undefined` en `null` para parámetros de SQLite.
 * expo-sqlite crashea el binder nativo (NullPointerException en
 * NativeDatabase.prepareAsync) si recibe `undefined` — solo acepta `null`.
 * Se aplica a todo campo que venga de una respuesta del backend, ya que su
 * forma real no siempre coincide exactamente con el tipo TS declarado.
 */
function nz<T>(value: T | null | undefined): T | null {
  return value === undefined ? null : value;
}

/** Enmascara un número de cuenta local para mostrar solo los últimos 4 dígitos. */
function maskAccountNumber(accountNumber: string): string {
  // Números más cortos que 4 dígitos destaparían el número completo — enmascarar todo.
  if (!accountNumber || accountNumber.length < 4) return "****";
  return `****${accountNumber.slice(-4)}`;
}

function maskedOrNull(accountNumber: string | null | undefined): string | null {
  return accountNumber == null ? null : maskAccountNumber(accountNumber);
}

// ─── Usuario ─────────────────────────────────────────────────────────────────
//
// El "último perfil de usuario conocido" (username, email, nombre — PII) se
// guarda en caché ENCRIPTADA vía `secure-user-cache.ts` (expo-secure-store),
// no en SQLite: es la pieza que le permite a `useAuthStore` reconocer al
// usuario y arrancar en modo offline sin exponer sus datos en texto plano en
// el archivo .db del dispositivo. Ver `secure-user-cache.ts` para el detalle.

export async function cacheUser(user: UserResponse): Promise<void> {
  await cacheUserProfileSecurely(user);
}

export async function getCachedUser(): Promise<UserResponse | null> {
  return getSecurelyCachedUserProfile();
}

export async function clearCachedUser(): Promise<void> {
  await clearSecurelyCachedUserProfile();
}

// ─── Poda del caché ──────────────────────────────────────────────────────────
//
// Tras un fetch COMPLETO del servidor se borran las filas cacheadas que el
// servidor ya no devolvió (borradas desde otro dispositivo o la web); sin esto
// quedaban como fantasmas en el caché offline. Flujo en la capa API:
// `getCachedIds` ANTES del GET → GET → `saveX(items, before)`. Solo se podan
// ids del snapshot previo: una fila creada o sincronizada mientras el GET
// viajaba no está en él, así que una respuesta "vieja" no la borra.
// Una lista paginada o filtrada NO poda (lo que no vino puede existir), salvo
// que el filtro acote el snapshot al mismo alcance (subcategorías por categoría).

/** Tablas con poda por `getCachedIds`. `categories` poda aparte (`saveCategories(…, true)`): FK y sin user_id. */
export type PrunableTable =
  | "bank_accounts"
  | "companies"
  | "subcategories"
  | "financial_assets"
  | "financial_liabilities";

/** Ids del servidor (positivos) cacheados para `userId` (y `categoryId`, en subcategorías). */
export async function getCachedIds(
  table: PrunableTable,
  userId: number,
  categoryId?: number,
): Promise<number[]> {
  const db = await getDatabase();
  // `table` es un literal de PrunableTable, no input externo.
  const rows = await db.getAllAsync<{ id: number }>(
    `SELECT id FROM ${table} WHERE id > 0 AND user_id = ?${categoryId ? " AND category_id = ?" : ""}`,
    categoryId ? [userId, categoryId] : [userId],
  );
  return rows.map((r) => r.id);
}

/**
 * Borra los ids de `before` que no vinieron en `keep`. Best-effort y fuera de
 * la transacción del upsert: si falla, el caché queda con fantasmas pero con
 * los datos frescos (antes un error aquí revertía todo el refresco en silencio).
 */
async function pruneMissing(
  table: PrunableTable,
  before: number[],
  keep: { id: number }[],
  guard = "",
): Promise<void> {
  const kept = new Set(keep.map((k) => k.id));
  const gone = before.filter((id) => !kept.has(id));
  if (gone.length === 0) return;
  try {
    const db = await getDatabase();
    await db.runAsync(
      `DELETE FROM ${table} WHERE id IN (${gone.map(() => "?").join(",")}) ${guard}`,
      gone,
    );
  } catch (err) {
    console.warn(`[cache] no se pudo podar ${table}`, err);
  }
}

/**
 * Nunca podar una fila creada offline (su `local_id` no es su id) ni una con
 * operaciones en la cola, activas o atascadas: son cambios sin sincronizar.
 */
function unsyncedGuard(table: "bank_accounts" | "companies"): string {
  return `AND local_id = CAST(id AS TEXT)
     AND NOT EXISTS (SELECT 1 FROM pending_operations p WHERE p.entity = '${table}' AND p.local_id = ${table}.local_id)`;
}

// ─── Categorías ──────────────────────────────────────────────────────────────

/**
 * Oculta (`is_active = 0`) y borra las categorías fuera de `keep`. Las que aún
 * referencia una transacción o subcategoría local no se pueden borrar (FK ON):
 * quedan ocultas, que es lo que ve el usuario online (desactivadas/ajenas).
 */
async function dropCategoriesNotIn(
  db: SQLite.SQLiteDatabase,
  keep: number[],
  onlyOwn = false,
): Promise<void> {
  const conds = [
    ...(keep.length ? [`id NOT IN (${keep.map(() => "?").join(",")})`] : []),
    // `onlyOwn`: el catálogo de sistema es global y compartido, nunca se descarta.
    ...(onlyOwn ? ["is_system = 0"] : []),
  ];
  const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
  await db.withTransactionAsync(async () => {
    await db.runAsync(`UPDATE categories SET is_active = 0 ${where}`, keep);
    await db.runAsync(
      `DELETE FROM categories ${where ? `${where} AND` : "WHERE"}
         NOT EXISTS (SELECT 1 FROM transactions t WHERE t.category_id = categories.id)
         AND NOT EXISTS (SELECT 1 FROM subcategories s WHERE s.category_id = categories.id)`,
      keep,
    );
  });
}

/**
 * `snapshot = true` SOLO con la respuesta completa de `GET /catalog/categories`
 * (sistema activas + propias activas del usuario): reemplaza el conjunto local,
 * podando lo que ya no viene (desactivadas, ajenas del usuario anterior). Un lote
 * parcial (p. ej. la categoría recién creada) NO poda. Un array vacío tampoco:
 * el catálogo del sistema nunca está vacío, así que vacío = respuesta anómala y
 * vaciar la caché dejaría el fallback offline sin categorías.
 */
export async function saveCategories(
  categories: CategoryResponse[],
  snapshot = false,
): Promise<void> {
  const db = await getDatabase();
  // Un solo `INSERT OR REPLACE` por lote en vez de uno por fila commiteado
  // individualmente — evita el overhead de commit repetido de SQLite cuando
  // el lote crece (ver hallazgo H2.2 de la auditoría de sept/2026).
  await db.withTransactionAsync(async () => {
    for (const cat of categories) {
      await db.runAsync(
        `INSERT OR REPLACE INTO categories (id, name, icon_key, color_hex, group_type, sort_order, is_active, is_system, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          nz(cat.id),
          nz(cat.name),
          nz(cat.icon_key),
          nz(cat.color_hex),
          nz(cat.group_type),
          nz(cat.sort_order) ?? 0,
          cat.is_active ? 1 : 0,
          // Un servidor viejo sin `is_system` solo devolvía el catálogo del sistema.
          cat.is_system === false ? 0 : 1,
          nz(cat.created_at),
        ],
      );
    }
  });
  if (snapshot && categories.length > 0) {
    // Best-effort, como `pruneMissing`: si falla, quedan fantasmas pero datos frescos.
    try {
      await dropCategoriesNotIn(db, categories.map((c) => c.id));
    } catch (err) {
      console.warn("[cache] no se pudo podar categories", err);
    }
  }
}

export async function getLocalCategories(): Promise<CategoryResponse[]> {
  const db = await getDatabase();
  // `WHERE is_active = 1` espeja CategoryRepository.findAll() del API: online el
  // usuario solo ve activas. `saveCategories(…, true)` poda lo que el servidor ya
  // no devuelve; lo que sigue referenciado por una fila local queda con is_active = 0.
  const rows = await db.getAllAsync<{
    id: number;
    name: string;
    icon_key: string | null;
    color_hex: string | null;
    group_type: string;
    sort_order: number;
    is_active: number;
    is_system: number | null;
    created_at: string;
  }>("SELECT * FROM categories WHERE is_active = 1");
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    icon_key: r.icon_key,
    color_hex: r.color_hex,
    group_type: r.group_type as CategoryResponse["group_type"],
    sort_order: r.sort_order,
    is_active: r.is_active === 1,
    is_system: r.is_system !== 0,
    created_at: r.created_at,
  }));
}

export async function saveSubcategories(
  subs: SubcategoryResponse[],
  /** Snapshot `getCachedIds` previo al fetch completo; omitir en lotes parciales (poda). */
  before?: number[],
): Promise<void> {
  const db = await getDatabase();
  for (const s of subs) {
    await db.runAsync(
      `INSERT OR REPLACE INTO subcategories (id, user_id, category_id, name, icon_key, color_hex, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        nz(s.id),
        nz(s.user_id),
        nz(s.category_id),
        nz(s.name),
        nz(s.icon_key),
        nz(s.color_hex),
        nz(s.created_at),
        nz(s.updated_at),
      ],
    );
  }
  if (before) await pruneMissing("subcategories", before, subs);
}

export async function getLocalSubcategories(
  userId: number,
  categoryId?: number,
): Promise<SubcategoryResponse[]> {
  const db = await getDatabase();
  const rows = await db.getAllAsync<{
    id: number;
    user_id: number;
    category_id: number;
    name: string;
    icon_key: string | null;
    color_hex: string | null;
    created_at: string;
    updated_at: string;
  }>(
    categoryId
      ? "SELECT * FROM subcategories WHERE user_id = ? AND category_id = ?"
      : "SELECT * FROM subcategories WHERE user_id = ?",
    categoryId ? [userId, categoryId] : [userId],
  );
  return rows.map((r) => ({
    id: r.id,
    user_id: r.user_id,
    category_id: r.category_id,
    name: r.name,
    icon_key: r.icon_key,
    color_hex: r.color_hex,
    created_at: r.created_at,
    updated_at: r.updated_at,
  }));
}

// ─── Cuentas bancarias ────────────────────────────────────────────────────────

export async function saveBankAccounts(
  accounts: BankAccountResponse[],
  /** Snapshot `getCachedIds` previo al fetch completo; omitir al guardar una fila suelta. */
  before?: number[],
): Promise<void> {
  const db = await getDatabase();
  // Ver comentario de `saveCategories` — un solo commit por lote.
  await db.withTransactionAsync(async () => {
    for (const a of accounts) {
      await db.runAsync(
        `INSERT OR REPLACE INTO bank_accounts
          (id, local_id, user_id, bank_name, account_type, balance, currency, is_primary, created_at, updated_at, is_pending_sync)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
        [
          nz(a.id),
          String(a.id),
          nz(a.user_id),
          nz(a.bank_name),
          nz(a.account_type),
          Number(a.display_balance ?? 0),
          nz(a.currency),
          a.is_primary ? 1 : 0,
          nz(a.created_at),
          nz(a.updated_at),
        ],
      );
    }
  });
  if (before) await pruneMissing("bank_accounts", before, accounts, unsyncedGuard("bank_accounts"));
}

export async function getLocalBankAccounts(
  userId: number,
): Promise<BankAccountResponse[]> {
  const db = await getDatabase();
  const rows = await db.getAllAsync<{
    id: number;
    local_id: string;
    user_id: number;
    bank_name: string;
    account_type: string;
    account_number: string | null;
    balance: number;
    currency: string;
    is_primary: number;
    created_at: string;
    updated_at: string;
    is_pending_sync: number;
  }>("SELECT * FROM bank_accounts WHERE user_id = ?", [userId]);
  return rows.map((r) => ({
    id: r.id,
    user_id: r.user_id,
    bank_name: r.bank_name,
    account_type: r.account_type as BankAccountResponse["account_type"],
    masked_account_number: r.account_number
      ? maskAccountNumber(r.account_number)
      : "****",
    display_balance: String(r.balance),
    currency: r.currency,
    is_primary: r.is_primary === 1,
    created_at: r.created_at,
    updated_at: r.updated_at,
    is_pending_sync: r.is_pending_sync === 1,
  }));
}

export async function createLocalBankAccount(
  userId: number,
  dto: CreateBankAccountDto,
  presetLocalId?: string,
): Promise<BankAccountResponse> {
  const db = await getDatabase();
  const localId = presetLocalId ?? generateLocalId();
  const timestamp = now();
  let rowId = 0;
  // INSERT + enqueue en una sola transacción: si algo falla a mitad,
  // no queda una fila `is_pending_sync=1` huérfana sin operación en la cola
  // (la cual nunca se sincronizaría — pérdida silenciosa).
  await db.withTransactionAsync(async () => {
    rowId = await nextLocalRowId(db, "bank_accounts");
    await db.runAsync(
      `INSERT INTO bank_accounts (id, local_id, user_id, bank_name, account_type, account_number, balance, currency, is_primary, created_at, updated_at, is_pending_sync)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      [
        rowId,
        localId,
        userId,
        nz(dto.bank_name),
        nz(dto.account_type),
        // En la tabla solo se guarda enmascarado; el payload de la cola
        // conserva el número real para el sync.
        maskedOrNull(dto.account_number),
        nz(dto.balance) ?? 0,
        dto.currency ?? "COP",
        dto.is_primary ? 1 : 0,
        timestamp,
        timestamp,
      ],
    );
    await enqueuePendingOperation(localId, "bank_accounts", "CREATE", {
      userId,
      ...dto,
      localId,
    });
  });
  return {
    id: rowId,
    user_id: userId,
    bank_name: dto.bank_name,
    account_type: dto.account_type,
    masked_account_number: maskAccountNumber(dto.account_number),
    display_balance: String(dto.balance),
    currency: dto.currency ?? "COP",
    is_primary: Boolean(dto.is_primary),
    created_at: timestamp,
    updated_at: timestamp,
  };
}

export async function updateLocalBankAccount(
  userId: number,
  id: number,
  dto: UpdateBankAccountDto,
): Promise<void> {
  const db = await getDatabase();
  const row = await db.getFirstAsync<{ local_id: string }>(
    "SELECT local_id FROM bank_accounts WHERE id = ?",
    [id],
  );
  if (!row) return;

  const timestamp = now();
  await db.runAsync(
    `UPDATE bank_accounts SET
      bank_name = COALESCE(?, bank_name),
      account_type = COALESCE(?, account_type),
      account_number = COALESCE(?, account_number),
      balance = COALESCE(?, balance),
      currency = COALESCE(?, currency),
      is_primary = COALESCE(?, is_primary),
      updated_at = ?
     WHERE id = ?`,
    [
      nz(dto.bank_name),
      nz(dto.account_type),
      maskedOrNull(dto.account_number),
      nz(dto.balance),
      nz(dto.currency),
      dto.is_primary === undefined ? null : dto.is_primary ? 1 : 0,
      timestamp,
      id,
    ],
  );
  await collapseOrEnqueueUpdate("bank_accounts", row.local_id, id, {
    userId,
    ...dto,
  });
}

/** Elimina sólo del caché local, sin tocar la cola de sincronización — usar cuando el borrado ya se confirmó con el servidor. */
export async function removeCachedBankAccount(id: number): Promise<void> {
  const db = await getDatabase();
  await db.runAsync("DELETE FROM bank_accounts WHERE id = ?", [id]);
}

export async function deleteLocalBankAccount(
  userId: number,
  id: number,
): Promise<void> {
  const db = await getDatabase();
  const row = await db.getFirstAsync<{ local_id: string }>(
    "SELECT local_id FROM bank_accounts WHERE id = ?",
    [id],
  );
  if (!row) return;
  await collapseOrEnqueueDelete("bank_accounts", row.local_id, { userId, id });
}

// ─── Transacciones ────────────────────────────────────────────────────────────

/**
 * Sin poda a propósito: la lista de transacciones es paginada y filtrada por
 * fechas, así que lo que no vino en una página puede seguir existiendo. Lo
 * mismo `saveObjectives`: hoy solo guarda filas sueltas de crear/editar.
 */
export async function saveTransactions(
  transactions: TransactionRecordResponse[],
): Promise<void> {
  const db = await getDatabase();
  // Ver comentario de `saveCategories` — un solo commit por lote. Relevante
  // aquí en particular: es la tabla con más filas por lote (hasta 200/500
  // según el `limit` de la query que llame a `saveTransactions`).
  await db.withTransactionAsync(async () => {
    for (const t of transactions) {
      await db.runAsync(
        `INSERT OR REPLACE INTO transactions
          (id, local_id, user_id, category_id, subcategory_id, account_id, asset_id, liability_id, objective_id, company_id,
           type, amount, currency, payment_method, is_fixed, fixed_type, frequency, due_day, reminder_days,
           installments, installment_value, source_bank, source_account, description, transaction_date, created_at, updated_at,
           recurring_id, needs_validation, is_pending_sync)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
        [
          nz(t.id),
          String(t.id),
          nz(t.user_id),
          nz(t.category_id),
          nz(t.subcategory_id),
          nz(t.account_id),
          nz(t.asset_id),
          nz(t.liability_id),
          nz(t.objective_id),
          nz(t.company_id),
          nz(t.type),
          nz(t.amount) ?? 0,
          nz(t.currency),
          nz(t.payment_method),
          t.is_fixed ? 1 : 0,
          nz(t.fixed_type),
          nz(t.frequency),
          nz(t.due_day),
          nz(t.reminder_days),
          nz(t.installments),
          nz(t.installment_value),
          nz(t.source_bank),
          nz(t.source_account),
          nz(t.description),
          nz(t.transaction_date),
          nz(t.created_at),
          nz(t.updated_at),
          nz(t.recurring_id),
          t.needs_validation ? 1 : 0,
        ],
      );
    }
  });
}

export async function getLocalTransactions(
  userId: number,
): Promise<TransactionRecordResponse[]> {
  const db = await getDatabase();
  const rows = await db.getAllAsync<{
    id: number;
    local_id: string;
    user_id: number;
    category_id: number | null;
    subcategory_id: number | null;
    account_id: number | null;
    asset_id: number | null;
    liability_id: number | null;
    objective_id: number | null;
    company_id: number | null;
    type: string;
    amount: number;
    currency: string;
    payment_method: string | null;
    is_fixed: number;
    fixed_type: string | null;
    frequency: string | null;
    due_day: number | null;
    reminder_days: number | null;
    installments: number | null;
    installment_value: number | null;
    source_bank: string | null;
    source_account: string | null;
    description: string | null;
    transaction_date: string;
    created_at: string;
    updated_at: string;
    recurring_id: number | null;
    needs_validation: number | null;
    is_pending_sync: number;
  }>(
    "SELECT * FROM transactions WHERE user_id = ? ORDER BY transaction_date DESC",
    [userId],
  );
  return rows.map((r) => ({
    id: r.id,
    user_id: r.user_id,
    category_id: r.category_id,
    subcategory_id: r.subcategory_id,
    account_id: r.account_id,
    asset_id: r.asset_id,
    liability_id: r.liability_id,
    objective_id: r.objective_id,
    company_id: r.company_id,
    type: r.type as TransactionRecordResponse["type"],
    amount: r.amount,
    currency: r.currency,
    payment_method: r.payment_method as TransactionRecordResponse["payment_method"],
    is_fixed: r.is_fixed === 1,
    fixed_type: r.fixed_type as TransactionRecordResponse["fixed_type"],
    frequency: r.frequency as TransactionRecordResponse["frequency"],
    due_day: r.due_day,
    reminder_days: r.reminder_days,
    installments: r.installments,
    installment_value: r.installment_value,
    source_bank: r.source_bank,
    source_account: r.source_account,
    description: r.description,
    transaction_date: r.transaction_date,
    created_at: r.created_at,
    updated_at: r.updated_at,
    recurring_id: r.recurring_id,
    needs_validation: r.needs_validation === 1,
    is_pending_sync: r.is_pending_sync === 1,
  }));
}

// ─── Recurrentes (caché de solo lectura, R8.4) ───────────────────────────────

/**
 * Reemplaza el caché con la lista COMPLETA del servidor (`listRecurring` sin
 * `status`): una lista filtrada borraría las demás. Sin cola: las escrituras
 * de recurrentes requieren conexión (R8.5).
 */
export async function saveRecurringTransactions(
  userId: number,
  rules: RecurringTransaction[],
): Promise<void> {
  const db = await getDatabase();
  await db.withTransactionAsync(async () => {
    await db.runAsync("DELETE FROM recurring_transactions WHERE user_id = ?", [userId]);
    for (const r of rules) {
      await db.runAsync(
        "INSERT OR REPLACE INTO recurring_transactions (id, user_id, payload) VALUES (?, ?, ?)",
        [r.id, userId, JSON.stringify(r)],
      );
    }
  });
}

export async function getLocalRecurringTransactions(
  userId: number,
): Promise<RecurringTransaction[]> {
  const db = await getDatabase();
  const rows = await db.getAllAsync<{ payload: string }>(
    "SELECT payload FROM recurring_transactions WHERE user_id = ? ORDER BY id",
    [userId],
  );
  return rows.map((r) => JSON.parse(r.payload) as RecurringTransaction);
}

export async function createLocalTransaction(
  userId: number,
  dto: CreateTransactionRecordDto,
  presetLocalId?: string,
): Promise<TransactionRecordResponse> {
  const db = await getDatabase();
  const localId = presetLocalId ?? generateLocalId();
  const timestamp = now();
  let rowId = 0;
  await db.withTransactionAsync(async () => {
    rowId = await nextLocalRowId(db, "transactions");
    await db.runAsync(
      `INSERT INTO transactions
        (id, local_id, user_id, category_id, subcategory_id, account_id, asset_id, liability_id, objective_id, company_id,
         type, amount, currency, payment_method, is_fixed, fixed_type, frequency, due_day, reminder_days,
         installments, installment_value, source_bank, source_account, description, transaction_date, created_at, updated_at, is_pending_sync)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      [
        rowId,
        localId,
        userId,
        dto.category_id ?? null,
        dto.subcategory_id ?? null,
        dto.account_id ?? null,
        dto.asset_id ?? null,
        dto.liability_id ?? null,
        dto.objective_id ?? null,
        dto.company_id ?? null,
        dto.type,
        dto.amount,
        dto.currency ?? "COP",
        dto.payment_method ?? null,
        dto.is_fixed ? 1 : 0,
        dto.fixed_type ?? null,
        dto.frequency ?? null,
        dto.due_day ?? null,
        dto.reminder_days ?? null,
        dto.installments ?? null,
        dto.installment_value ?? null,
        dto.source_bank ?? null,
        dto.source_account ?? null,
        dto.description ?? null,
        dto.transaction_date ?? timestamp,
        timestamp,
        timestamp,
      ],
    );
    await enqueuePendingOperation(localId, "transactions", "CREATE", {
      userId,
      ...dto,
      localId,
    });
  });
  return {
    id: rowId,
    user_id: userId,
    category_id: dto.category_id ?? null,
    subcategory_id: dto.subcategory_id ?? null,
    account_id: dto.account_id ?? null,
    asset_id: dto.asset_id ?? null,
    liability_id: dto.liability_id ?? null,
    objective_id: dto.objective_id ?? null,
    company_id: dto.company_id ?? null,
    type: dto.type,
    amount: dto.amount,
    currency: dto.currency ?? "COP",
    payment_method: dto.payment_method ?? null,
    is_fixed: Boolean(dto.is_fixed),
    fixed_type: dto.fixed_type ?? null,
    frequency: dto.frequency ?? null,
    due_day: dto.due_day ?? null,
    reminder_days: dto.reminder_days ?? null,
    installments: dto.installments ?? null,
    installment_value: dto.installment_value ?? null,
    source_bank: dto.source_bank ?? null,
    source_account: dto.source_account ?? null,
    description: dto.description ?? null,
    transaction_date: dto.transaction_date ?? timestamp,
    created_at: timestamp,
    updated_at: timestamp,
  };
}

export async function updateLocalTransaction(
  userId: number,
  id: number,
  dto: UpdateTransactionRecordDto,
): Promise<void> {
  const db = await getDatabase();
  const row = await db.getFirstAsync<{ local_id: string }>(
    "SELECT local_id FROM transactions WHERE id = ?",
    [id],
  );
  if (!row) return;

  const timestamp = now();
  await db.runAsync(
    `UPDATE transactions SET
      category_id = COALESCE(?, category_id),
      subcategory_id = COALESCE(?, subcategory_id),
      account_id = COALESCE(?, account_id),
      asset_id = COALESCE(?, asset_id),
      liability_id = COALESCE(?, liability_id),
      objective_id = COALESCE(?, objective_id),
      company_id = COALESCE(?, company_id),
      type = COALESCE(?, type),
      amount = COALESCE(?, amount),
      currency = COALESCE(?, currency),
      payment_method = COALESCE(?, payment_method),
      is_fixed = COALESCE(?, is_fixed),
      fixed_type = COALESCE(?, fixed_type),
      frequency = COALESCE(?, frequency),
      due_day = COALESCE(?, due_day),
      reminder_days = COALESCE(?, reminder_days),
      installments = COALESCE(?, installments),
      installment_value = COALESCE(?, installment_value),
      source_bank = COALESCE(?, source_bank),
      source_account = COALESCE(?, source_account),
      description = COALESCE(?, description),
      transaction_date = COALESCE(?, transaction_date),
      updated_at = ?
     WHERE id = ?`,
    [
      nz(dto.category_id),
      nz(dto.subcategory_id),
      nz(dto.account_id),
      nz(dto.asset_id),
      nz(dto.liability_id),
      nz(dto.objective_id),
      nz(dto.company_id),
      nz(dto.type),
      nz(dto.amount),
      nz(dto.currency),
      nz(dto.payment_method),
      dto.is_fixed === undefined ? null : dto.is_fixed ? 1 : 0,
      nz(dto.fixed_type),
      nz(dto.frequency),
      nz(dto.due_day),
      nz(dto.reminder_days),
      nz(dto.installments),
      nz(dto.installment_value),
      nz(dto.source_bank),
      nz(dto.source_account),
      nz(dto.description),
      nz(dto.transaction_date),
      timestamp,
      id,
    ],
  );
  await collapseOrEnqueueUpdate("transactions", row.local_id, id, {
    userId,
    ...dto,
  });
}

/** Elimina sólo del caché local, sin tocar la cola de sincronización — usar cuando el borrado ya se confirmó con el servidor. */
export async function removeCachedTransaction(id: number): Promise<void> {
  const db = await getDatabase();
  await db.runAsync("DELETE FROM transactions WHERE id = ?", [id]);
}

export async function deleteLocalTransaction(
  userId: number,
  id: number,
): Promise<void> {
  const db = await getDatabase();
  const row = await db.getFirstAsync<{ local_id: string }>(
    "SELECT local_id FROM transactions WHERE id = ?",
    [id],
  );
  if (!row) return;
  await collapseOrEnqueueDelete("transactions", row.local_id, { userId, id });
}

// ─── Objetivos financieros ───────────────────────────────────────────────────

export async function saveObjectives(
  objectives: FinancialObjectiveResponse[],
): Promise<void> {
  const db = await getDatabase();
  // Ver comentario de `saveCategories` — un solo commit por lote.
  await db.withTransactionAsync(async () => {
    for (const o of objectives) {
      await db.runAsync(
        `INSERT OR REPLACE INTO financial_objectives
          (id, local_id, user_id, name, type, target_amount, current_balance, start_date, end_date, is_completed, created_at, updated_at, months_of_expenses_covered, is_pending_sync)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
        [
          nz(o.id),
          String(o.id),
          nz(o.user_id),
          nz(o.name),
          nz(o.type),
          nz(o.target_amount),
          nz(o.current_balance) ?? 0,
          nz(o.start_date),
          nz(o.end_date),
          o.is_completed ? 1 : 0,
          nz(o.created_at),
          nz(o.updated_at),
          nz(o.months_of_expenses_covered),
        ],
      );
    }
  });
}

export async function getLocalObjectives(
  userId: number,
): Promise<FinancialObjectiveResponse[]> {
  const db = await getDatabase();
  const rows = await db.getAllAsync<{
    id: number;
    local_id: string;
    user_id: number;
    name: string;
    type: string;
    target_amount: number | null;
    current_balance: number;
    start_date: string | null;
    end_date: string | null;
    is_completed: number;
    created_at: string;
    updated_at: string;
    months_of_expenses_covered: number | null;
    is_pending_sync: number;
  }>("SELECT * FROM financial_objectives WHERE user_id = ?", [userId]);
  return rows.map((r) => ({
    id: r.id,
    user_id: r.user_id,
    name: r.name,
    type: r.type as FinancialObjectiveResponse["type"],
    target_amount: r.target_amount,
    current_balance: r.current_balance,
    start_date: r.start_date,
    end_date: r.end_date,
    is_completed: r.is_completed === 1,
    created_at: r.created_at,
    updated_at: r.updated_at,
    // Último valor conocido offline: es un cálculo derivado del backend
    // (balance / gasto promedio 3 meses), no un dato editable localmente, así
    // que no se recalcula aquí — puede quedar desactualizado hasta el
    // próximo sync, lo cual es aceptable para un campo de solo lectura.
    months_of_expenses_covered: r.months_of_expenses_covered,
    is_pending_sync: r.is_pending_sync === 1,
  }));
}

export async function createLocalObjective(
  userId: number,
  dto: CreateFinancialObjectiveDto,
  presetLocalId?: string,
): Promise<FinancialObjectiveResponse> {
  const db = await getDatabase();
  const localId = presetLocalId ?? generateLocalId();
  const timestamp = now();
  let rowId = 0;
  await db.withTransactionAsync(async () => {
    rowId = await nextLocalRowId(db, "financial_objectives");
    await db.runAsync(
      `INSERT INTO financial_objectives
        (id, local_id, user_id, name, type, target_amount, current_balance, start_date, end_date, is_completed, created_at, updated_at, is_pending_sync)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 1)`,
      [
        rowId,
        localId,
        userId,
        dto.name,
        dto.type,
        dto.target_amount ?? null,
        dto.current_balance ?? 0,
        dto.start_date ?? null,
        dto.end_date ?? null,
        timestamp,
        timestamp,
      ],
    );
    await enqueuePendingOperation(localId, "financial_objectives", "CREATE", {
      userId,
      ...dto,
      localId,
    });
  });
  return {
    id: rowId,
    user_id: userId,
    name: dto.name,
    type: dto.type,
    target_amount: dto.target_amount ?? null,
    current_balance: dto.current_balance ?? 0,
    start_date: dto.start_date ?? null,
    end_date: dto.end_date ?? null,
    is_completed: false,
    created_at: timestamp,
    updated_at: timestamp,
    // Se calcula solo en el backend; un objetivo creado offline aún no tiene
    // gasto promedio de los últimos 3 meses con el que calcularlo.
    months_of_expenses_covered: null,
  };
}

export async function updateLocalObjective(
  userId: number,
  id: number,
  dto: UpdateFinancialObjectiveDto,
): Promise<void> {
  const db = await getDatabase();
  const row = await db.getFirstAsync<{ local_id: string }>(
    "SELECT local_id FROM financial_objectives WHERE id = ?",
    [id],
  );
  if (!row) return;

  const timestamp = now();
  await db.runAsync(
    `UPDATE financial_objectives SET
      name = COALESCE(?, name),
      type = COALESCE(?, type),
      target_amount = COALESCE(?, target_amount),
      current_balance = COALESCE(?, current_balance),
      start_date = COALESCE(?, start_date),
      end_date = COALESCE(?, end_date),
      updated_at = ?
     WHERE id = ?`,
    [
      nz(dto.name),
      nz(dto.type),
      nz(dto.target_amount),
      nz(dto.current_balance),
      nz(dto.start_date),
      nz(dto.end_date),
      timestamp,
      id,
    ],
  );
  await collapseOrEnqueueUpdate("financial_objectives", row.local_id, id, {
    userId,
    ...dto,
  });
}

/** Elimina sólo del caché local, sin tocar la cola de sincronización — usar cuando el borrado ya se confirmó con el servidor. */
export async function removeCachedObjective(id: number): Promise<void> {
  const db = await getDatabase();
  await db.runAsync("DELETE FROM financial_objectives WHERE id = ?", [id]);
}

export async function deleteLocalObjective(
  userId: number,
  id: number,
): Promise<void> {
  const db = await getDatabase();
  const row = await db.getFirstAsync<{ local_id: string }>(
    "SELECT local_id FROM financial_objectives WHERE id = ?",
    [id],
  );
  if (!row) return;
  await collapseOrEnqueueDelete("financial_objectives", row.local_id, {
    userId,
    id,
  });
}

// ─── Empresas ────────────────────────────────────────────────────────────────
//
// Se usan para asociar una transacción a una empresa/pagador y para la
// creación inline "al vuelo" desde el formulario de transacciones. Solo
// soportan CREATE offline (no editar/borrar desde móvil todavía).

export async function saveCompanies(
  companies: EmpresaResponse[],
  /** Snapshot `getCachedIds` previo al fetch completo; omitir al guardar una fila suelta. */
  before?: number[],
): Promise<void> {
  const db = await getDatabase();
  // Ver comentario de `saveCategories` — un solo commit por lote.
  await db.withTransactionAsync(async () => {
    for (const c of companies) {
      await db.runAsync(
        `INSERT OR REPLACE INTO companies (id, local_id, user_id, name, default_category_id, created_at, updated_at, is_pending_sync)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0)`,
        [
          nz(c.id),
          String(c.id),
          nz(c.user_id),
          nz(c.name),
          nz(c.default_category_id),
          nz(c.created_at),
          nz(c.updated_at),
        ],
      );
    }
  });
  if (before) await pruneMissing("companies", before, companies, unsyncedGuard("companies"));
}

export async function getLocalCompanies(userId: number): Promise<EmpresaResponse[]> {
  const db = await getDatabase();
  const rows = await db.getAllAsync<{
    id: number;
    user_id: number;
    name: string;
    default_category_id: number | null;
    created_at: string;
    updated_at: string;
    is_pending_sync: number;
  }>("SELECT * FROM companies WHERE user_id = ?", [userId]);
  return rows.map((r) => ({
    id: r.id,
    user_id: r.user_id,
    name: r.name,
    default_category_id: r.default_category_id,
    created_at: r.created_at,
    updated_at: r.updated_at,
    is_pending_sync: r.is_pending_sync === 1,
  }));
}

export async function createLocalCompany(
  userId: number,
  dto: CreateEmpresaDto,
  presetLocalId?: string,
): Promise<EmpresaResponse> {
  const db = await getDatabase();
  const localId = presetLocalId ?? generateLocalId();
  const timestamp = now();
  let rowId = 0;
  await db.withTransactionAsync(async () => {
    rowId = await nextLocalRowId(db, "companies");
    await db.runAsync(
      `INSERT INTO companies (id, local_id, user_id, name, default_category_id, created_at, updated_at, is_pending_sync)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
      [rowId, localId, userId, dto.name, dto.default_category_id ?? null, timestamp, timestamp],
    );
    await enqueuePendingOperation(localId, "companies", "CREATE", {
      userId,
      ...dto,
      localId,
    });
  });
  return {
    id: rowId,
    user_id: userId,
    name: dto.name,
    default_category_id: dto.default_category_id ?? null,
    created_at: timestamp,
    updated_at: timestamp,
  };
}

// ─── Activos y pasivos financieros (caché de solo lectura) ───────────────────
//
// Se usan para el selector de "patrimonio asociado" en el formulario de
// transacciones. A diferencia de cuentas/objetivos/empresas, todavía no
// soportan creación inline desde móvil — solo se cachea lo que trae el
// servidor para que el selector funcione sin conexión.

export async function saveFinancialAssets(
  assets: FinancialAssetResponse[],
  /** Snapshot `getCachedIds` previo al fetch completo (activa la poda). */
  before?: number[],
): Promise<void> {
  const db = await getDatabase();
  for (const a of assets) {
    await db.runAsync(
      `INSERT OR REPLACE INTO financial_assets (id, user_id, asset_type, name, current_value, current_yield, currency, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        nz(a.id),
        nz(a.user_id),
        nz(a.asset_type),
        nz(a.name),
        nz(a.current_value) ?? 0,
        nz(a.current_yield),
        nz(a.currency),
        nz(a.created_at),
        nz(a.updated_at),
      ],
    );
  }
  if (before) await pruneMissing("financial_assets", before, assets);
}

export async function getLocalFinancialAssets(
  userId: number,
): Promise<FinancialAssetResponse[]> {
  const db = await getDatabase();
  const rows = await db.getAllAsync<{
    id: number;
    user_id: number;
    asset_type: string;
    name: string;
    current_value: number;
    current_yield: number | null;
    currency: string;
    created_at: string;
    updated_at: string;
  }>("SELECT * FROM financial_assets WHERE user_id = ?", [userId]);
  return rows.map((r) => ({
    id: r.id,
    user_id: r.user_id,
    asset_type: r.asset_type as FinancialAssetResponse["asset_type"],
    name: r.name,
    current_value: r.current_value,
    current_yield: r.current_yield,
    currency: r.currency,
    created_at: r.created_at,
    updated_at: r.updated_at,
  }));
}

export async function saveFinancialLiabilities(
  liabilities: FinancialLiabilityResponse[],
  /** Snapshot `getCachedIds` previo al fetch completo (activa la poda). */
  before?: number[],
): Promise<void> {
  const db = await getDatabase();
  for (const l of liabilities) {
    await db.runAsync(
      `INSERT OR REPLACE INTO financial_liabilities (id, user_id, liability_type, name, current_balance, interest_rate, currency, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        nz(l.id),
        nz(l.user_id),
        nz(l.liability_type),
        nz(l.name),
        nz(l.current_balance) ?? 0,
        nz(l.interest_rate),
        nz(l.currency),
        nz(l.created_at),
        nz(l.updated_at),
      ],
    );
  }
  if (before) await pruneMissing("financial_liabilities", before, liabilities);
}

export async function getLocalFinancialLiabilities(
  userId: number,
): Promise<FinancialLiabilityResponse[]> {
  const db = await getDatabase();
  const rows = await db.getAllAsync<{
    id: number;
    user_id: number;
    liability_type: string;
    name: string;
    current_balance: number;
    interest_rate: number | null;
    currency: string;
    created_at: string;
    updated_at: string;
  }>("SELECT * FROM financial_liabilities WHERE user_id = ?", [userId]);
  return rows.map((r) => ({
    id: r.id,
    user_id: r.user_id,
    liability_type: r.liability_type as FinancialLiabilityResponse["liability_type"],
    name: r.name,
    current_balance: r.current_balance,
    interest_rate: r.interest_rate ?? undefined,
    currency: r.currency,
    created_at: r.created_at,
    updated_at: r.updated_at,
  }));
}

// ─── Colapso de UPDATE/DELETE sobre un CREATE aún no sincronizado ────────────

/** Tablas permitidas para las operaciones de colapso (evita inyección de nombre de tabla). */
const ENTITY_TABLES = new Map<string, string>([
  ["transactions", "transactions"],
  ["bank_accounts", "bank_accounts"],
  ["financial_objectives", "financial_objectives"],
  ["companies", "companies"],
]);

async function findPendingCreateOperation(
  entity: string,
  localId: string,
): Promise<PendingOperation | null> {
  const db = await getDatabase();
  const row = await db.getFirstAsync<PendingOperationRow>(
    "SELECT * FROM pending_operations WHERE entity = ? AND local_id = ? AND operation = 'CREATE'",
    [entity, localId],
  );
  return row ? toPendingOperation(row) : null;
}

async function updatePendingOperationPayload(
  id: number,
  payload: Record<string, unknown>,
): Promise<void> {
  const db = await getDatabase();
  await db.runAsync("UPDATE pending_operations SET payload = ? WHERE id = ?", [
    JSON.stringify(payload),
    id,
  ]);
}

/**
 * Si el registro todavía tiene un CREATE pendiente de sincronizar, mutar ese
 * payload en vez de encolar un UPDATE aparte (evita un UPDATE apuntando a un
 * id que todavía no existe en el servidor). Si ya sincronizó, encolar el
 * UPDATE normalmente.
 */
async function collapseOrEnqueueUpdate(
  entity: string,
  localId: string,
  id: number,
  changes: Record<string, unknown>,
): Promise<void> {
  const pendingCreate = await findPendingCreateOperation(entity, localId);
  if (pendingCreate) {
    // Payload dañado: mezclar los cambios sobre `{}` lo "repararía" con un
    // CREATE incompleto. Se deja atascado para que el usuario lo descarte.
    if (pendingCreate.lastError === CORRUPT_PAYLOAD_REASON) return;
    // El CREATE aún no tiene un id de servidor — no se agrega `id` al payload,
    // sólo se mezclan los campos modificados sobre el DTO de creación original.
    await updatePendingOperationPayload(pendingCreate.id, {
      ...pendingCreate.payload,
      ...changes,
    });
  } else if (id > 0) {
    // Un id local (negativo) sin CREATE pendiente no existe en el servidor:
    // no hay nada que actualizar allá.
    await enqueuePendingOperation(localId, entity, "UPDATE", { ...changes, id });
  }
}

/**
 * Si el registro todavía tiene un CREATE pendiente de sincronizar, borrar
 * ambos localmente sin tocar la red (nunca llegó a existir en el servidor).
 * Si ya sincronizó, encolar el DELETE normalmente.
 */
async function collapseOrEnqueueDelete(
  entity: string,
  localId: string,
  payload: Record<string, unknown>,
): Promise<void> {
  const table = ENTITY_TABLES.get(entity);
  if (!table) return;
  const pendingCreate = await findPendingCreateOperation(entity, localId);
  if (pendingCreate) {
    // Nunca llegó a existir en el servidor: no hace falta el `payload`
    // (id/userId) porque no se enviará ninguna petición de red.
    await deletePendingOperation(pendingCreate.id);
  } else if (Number(payload.id) > 0) {
    await enqueuePendingOperation(localId, entity, "DELETE", payload);
  }
  const db = await getDatabase();
  await db.runAsync(`DELETE FROM ${table} WHERE local_id = ?`, [localId]);
}

// ─── Cola de operaciones pendientes ──────────────────────────────────────────

export async function enqueuePendingOperation(
  localId: string,
  entity: string,
  operation: "CREATE" | "UPDATE" | "DELETE",
  payload: Record<string, unknown>,
): Promise<void> {
  const db = await getDatabase();
  await db.runAsync(
    `INSERT INTO pending_operations (local_id, entity, operation, payload) VALUES (?, ?, ?, ?)`,
    [localId, entity, operation, JSON.stringify(payload)],
  );
}

export interface PendingOperation {
  id: number;
  localId: string;
  entity: string;
  operation: "CREATE" | "UPDATE" | "DELETE";
  payload: Record<string, unknown>;
  retryCount: number;
  /** Motivo del rechazo 4xx del servidor; `null` si no falló de forma permanente. */
  lastError: string | null;
}

interface PendingOperationRow {
  id: number;
  local_id: string;
  entity: string;
  operation: string;
  payload: string;
  retry_count: number;
  last_error: string | null;
}

/**
 * Un payload que no es JSON válido no tumba la lectura de toda la cola: la
 * operación sale atascada (el sync la salta) con un motivo, lista para
 * "Descartar". "Reintentar" no la revive: se vuelve a leer como atascada.
 */
function toPendingOperation(r: PendingOperationRow): PendingOperation {
  const payload = parsePayload(r.payload);
  return {
    id: r.id,
    localId: r.local_id,
    entity: r.entity,
    operation: r.operation as "CREATE" | "UPDATE" | "DELETE",
    payload: payload ?? {},
    retryCount: payload ? r.retry_count : Math.max(r.retry_count, MAX_RETRIES),
    lastError: payload ? (r.last_error ?? null) : CORRUPT_PAYLOAD_REASON,
  };
}

export async function getPendingOperations(): Promise<PendingOperation[]> {
  const db = await getDatabase();
  const rows = await db.getAllAsync<PendingOperationRow>(
    "SELECT * FROM pending_operations ORDER BY id ASC",
  );
  return rows.map(toPendingOperation);
}

export async function deletePendingOperation(id: number): Promise<void> {
  const db = await getDatabase();
  await db.runAsync("DELETE FROM pending_operations WHERE id = ?", [id]);
}

export async function incrementRetryCount(id: number): Promise<void> {
  const db = await getDatabase();
  await db.runAsync(
    "UPDATE pending_operations SET retry_count = retry_count + 1 WHERE id = ?",
    [id],
  );
}

/**
 * El servidor rechazó la operación (4xx): se deja de reintentar sola
 * (`retry_count = maxRetries`) y se guarda el motivo. No se borra: el
 * usuario decide reintentarla (ver `resetStuckOperations`).
 */
export async function markOperationFailed(
  id: number,
  reason: string,
  maxRetries: number,
): Promise<void> {
  const db = await getDatabase();
  await db.runAsync(
    "UPDATE pending_operations SET retry_count = ?, last_error = ? WHERE id = ?",
    [maxRetries, reason, id],
  );
}

/** "Reintentar": devuelve a la cola activa las operaciones que agotaron reintentos. */
export async function resetStuckOperations(maxRetries: number): Promise<void> {
  const db = await getDatabase();
  await db.runAsync(
    "UPDATE pending_operations SET retry_count = 0, last_error = NULL WHERE retry_count >= ?",
    [maxRetries],
  );
}

/**
 * "Descartar": saca de la cola las operaciones indicadas y la fila local que
 * editaban. Un CREATE nunca llegó al servidor (si no, quedaría un registro
 * fantasma que jamás sincroniza); un UPDATE deja la fila con cambios que el
 * servidor no tiene, o que ya no existe allá (404): el refetch la repone si
 * sigue existiendo. Un DELETE ya borró su fila; el refetch la repone.
 */
export async function discardPendingOperations(ids: number[]): Promise<void> {
  const db = await getDatabase();
  await db.withTransactionAsync(async () => {
    for (const id of ids) {
      const op = await db.getFirstAsync<{ entity: string; operation: string; local_id: string }>(
        "SELECT entity, operation, local_id FROM pending_operations WHERE id = ?",
        [id],
      );
      if (!op) continue;
      const table = ENTITY_TABLES.get(op.entity);
      if (op.operation !== "DELETE" && table) {
        await db.runAsync(`DELETE FROM ${table} WHERE local_id = ?`, [op.local_id]);
      }
      await db.runAsync("DELETE FROM pending_operations WHERE id = ?", [id]);
    }
  });
}

/**
 * Marca una fila como sincronizada: su id local pasa a ser el del servidor.
 * Remapea las referencias a ese id (transacciones, pagos y payloads de la
 * cola). Si el servidor ya estaba cacheado con ese id (refetch antes de
 * marcar), gana la fila del servidor y se descarta la local.
 */
export async function markEntitySynced(
  entity: string,
  localId: string,
  serverId: number,
): Promise<void> {
  // Whitelist estricta: solo tablas conocidas para evitar inyección de nombre de tabla
  const ALLOWED_TABLES = new Map<string, string>([
    ["transactions", "transactions"],
    ["bank_accounts", "bank_accounts"],
    ["financial_objectives", "financial_objectives"],
    ["companies", "companies"],
  ]);
  const table = ALLOWED_TABLES.get(entity);
  if (!table) return;

  // Validar que serverId sea un entero positivo antes de usarlo
  if (!Number.isInteger(serverId) || serverId <= 0) return;

  const db = await getDatabase();
  const row = await db.getFirstAsync<{ id: number }>(
    `SELECT id FROM ${table} WHERE local_id = ?`,
    [localId],
  );
  if (!row) return;
  const oldId = row.id;

  await db.withTransactionAsync(async () => {
    if (oldId !== serverId) {
      // Las FK hijas (objective_payments) se validan al COMMIT, no por sentencia.
      await db.execAsync("PRAGMA defer_foreign_keys = ON");
      await remapReferences(db, entity, oldId, serverId);
    }
    const serverRow =
      oldId !== serverId &&
      (await db.getFirstAsync(`SELECT 1 FROM ${table} WHERE id = ?`, [serverId]));
    if (serverRow) {
      await db.runAsync(`DELETE FROM ${table} WHERE local_id = ?`, [localId]);
    } else {
      await db.runAsync(
        `UPDATE ${table} SET id = ?, is_pending_sync = 0, local_id = ? WHERE local_id = ?`,
        [serverId, String(serverId), localId],
      );
    }
  });
}
