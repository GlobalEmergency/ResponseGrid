import {
  and,
  eq,
  inArray,
  isNull,
  sql,
  type SQL,
  type SQLWrapper,
} from 'drizzle-orm';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import type { NodePgQueryResultHKT } from 'drizzle-orm/node-postgres';
import { Db } from '../../../../shared/db';
import { SupplyLineSnapshot } from '@globalemergency/warehouse-core/kernel';
import {
  SupplyLineSource,
  SupplyLinkBackfillRepository,
  SupplyLinkPatch,
  UnlinkedLineGroup,
} from '@globalemergency/warehouse-core/catalog';
import { containersTable } from './schema';
import { shipmentsTable } from '../../../logistics/infrastructure/drizzle/schema';
import { needItemsTable } from '../../../needs/infrastructure/drizzle/schema';
import { offerItemsTable } from '../../../offers/infrastructure/drizzle/schema';
import { donationIntakeLinesTable } from '../../../offers/infrastructure/drizzle/donation-intake-schema';
import { resourceItemsTable } from '../../../resources/infrastructure/drizzle/schema';

/**
 * Las cuatro tablas relacionales con columna `supply_id` (migración 0045).
 * Comparten estructura por construcción (factory `supplyLineColumns`), así que
 * un único registro sirve a `listUnlinked` y `applyLinks`: añadir la próxima
 * fuente es una entrada aquí + el literal en `SupplyLineSource`, sin clonar
 * bloques en dos métodos.
 */
const LINE_TABLES = [
  ['need_items', needItemsTable],
  ['offer_items', offerItemsTable],
  ['resource_items', resourceItemsTable],
  ['donation_intake_lines', donationIntakeLinesTable],
] as const;

/** Ejecutor común a `Db` y a la transacción de `applyLinks`. */
type Executor = PgDatabase<NodePgQueryResultHKT>;

/** Fila jsonb de un agregado: su id + el array completo de líneas. */
interface JsonbLineRow {
  id: string;
  lines: SupplyLineSnapshot[];
}

/**
 * Una fuente de líneas jsonb embebidas en un agregado (`containers.lines`,
 * `shipments.items`). Ambas guardan `SupplyLineSnapshot[]`, así que comparten
 * el mismo relink read-modify-write; añadir la próxima es una entrada en
 * {@link JSONB_LINE_SOURCES} + el literal en `SupplyLineSource`.
 */
interface JsonbLineSource {
  source: SupplyLineSource;
  /** Columna jsonb con las líneas (para los filtros `EXISTS`). */
  column: SQLWrapper;
  /** Lee (id, líneas) de las filas que cumplen `where`, opcionalmente `FOR UPDATE`. */
  select(db: Executor, where: SQL, forUpdate: boolean): Promise<JsonbLineRow[]>;
  /** Sobrescribe el array completo de líneas de una fila. */
  update(db: Executor, id: string, lines: SupplyLineSnapshot[]): Promise<void>;
}

const JSONB_LINE_SOURCES: readonly JsonbLineSource[] = [
  {
    source: 'container_lines',
    column: containersTable.lines,
    async select(db, where, forUpdate) {
      const query = db
        .select({ id: containersTable.id, lines: containersTable.lines })
        .from(containersTable)
        .where(where);
      return forUpdate ? query.for('update') : query;
    },
    async update(db, id, lines) {
      await db
        .update(containersTable)
        .set({ lines, updatedAt: new Date() })
        .where(eq(containersTable.id, id));
    },
  },
  {
    source: 'shipment_items',
    column: shipmentsTable.items,
    async select(db, where, forUpdate) {
      const query = db
        .select({ id: shipmentsTable.id, lines: shipmentsTable.items })
        .from(shipmentsTable)
        .where(where);
      return forUpdate ? query.for('update') : query;
    },
    async update(db, id, lines) {
      await db
        .update(shipmentsTable)
        .set({ items: lines, updatedAt: new Date() })
        .where(eq(shipmentsTable.id, id));
    },
  },
];

/**
 * Las líneas de la columna jsonb como filas `l`, solo las que son objetos. Un
 * `items`/`lines` legacy que no sea array (0034 solo reescribió los arrays) se
 * trata como vacío: con `jsonb_array_elements` a secas Postgres lanzaría
 * "cannot extract elements" y tumbaría el backfill entero. El CASE (y no un
 * `AND` previo) garantiza el orden de evaluación.
 */
function unlinkedLineElements(column: SQLWrapper): SQL {
  return sql`SELECT 1 FROM jsonb_array_elements(
      CASE WHEN jsonb_typeof(${column}) = 'array' THEN ${column} ELSE '[]'::jsonb END
    ) AS l
    WHERE jsonb_typeof(l) = 'object' AND (l->>'supplyId') IS NULL`;
}

/** Filas con alguna línea jsonb aún sin enlazar (clave ausente o null). */
function hasUnlinkedLine(column: SQLWrapper): SQL {
  return sql`EXISTS (${unlinkedLineElements(column)})`;
}

/** Filas con alguna línea sin enlazar cuyo `name` crudo esté en `names`. */
function hasUnlinkedLineNamed(
  column: SQLWrapper,
  names: readonly string[],
): SQL {
  const nameList = sql.join(
    names.map((name) => sql`${name}`),
    sql`, `,
  );
  return sql`EXISTS (
    ${unlinkedLineElements(column)} AND (l->>'name') IN (${nameList})
  )`;
}

/**
 * Línea jsonb aún sin enlazar. El jsonb legacy puede traer elementos que no
 * son una línea (null, escalares, objetos sin `name`): se ignoran y se
 * conservan tal cual en vez de lanzar y revertir todo el backfill.
 */
function isUnlinkedLine(line: unknown): line is SupplyLineSnapshot {
  if (typeof line !== 'object' || line === null) return false;
  const { name, supplyId } = line as Partial<SupplyLineSnapshot>;
  return typeof name === 'string' && supplyId == null;
}

/**
 * Reenlaza un array de líneas jsonb (de un contenedor o de una expedición):
 * fija `supplyId` en las líneas aún sin enlazar cuyo `name` crudo esté en el
 * mapa. Pura para testearla sin BD; las líneas ya enlazadas nunca se tocan
 * (idempotencia). Las líneas legacy sin clave `supplyId` cuentan como sin
 * enlazar.
 */
export function relinkSupplyLines(
  lines: readonly SupplyLineSnapshot[],
  supplyIdByName: ReadonlyMap<string, string>,
): { lines: SupplyLineSnapshot[]; relinked: number } {
  let relinked = 0;
  const next = lines.map((line) => {
    if (!isUnlinkedLine(line)) return line;
    const supplyId = supplyIdByName.get(line.name);
    if (supplyId === undefined) return line;
    relinked += 1;
    return { ...line, supplyId };
  });
  return { lines: next, relinked };
}

/**
 * Backfill de soft-links sobre las tablas de {@link LINE_TABLES} y sobre las
 * líneas jsonb de {@link JSONB_LINE_SOURCES} (`containers.lines` y
 * `shipments.items`, #317). Las tablas de otros contextos se
 * importan directamente (mismo patrón que identity/metrics): esto es una
 * operación de gobernanza del catálogo que corre por debajo de los agregados,
 * y el guard `supply_id IS NULL` garantiza que nunca pisa un enlace ya hecho.
 * También enlaza líneas de contenedores sellados/expedidos y de expediciones en
 * estado terminal (entregadas/fallidas/canceladas) a propósito: el soft-link es
 * metadato de catálogo, no altera el contenido declarado (name/quantity) que
 * congela el sellado o el cierre de la expedición.
 */
export class DrizzleSupplyLinkBackfillRepository implements SupplyLinkBackfillRepository {
  constructor(private readonly db: Db) {}

  async listUnlinked(): Promise<UnlinkedLineGroup[]> {
    const perTable = await Promise.all(
      LINE_TABLES.map(async ([source, table]) => {
        const rows = await this.db
          .select({
            name: table.name,
            lines: sql<number>`count(*)::int`,
          })
          .from(table)
          .where(isNull(table.supplyId))
          .groupBy(table.name);
        return rows.map((row): UnlinkedLineGroup => ({
          source,
          name: row.name,
          lines: row.lines,
        }));
      }),
    );

    const groups = perTable.flat();
    for (const jsonb of JSONB_LINE_SOURCES) {
      const rows = await jsonb.select(
        this.db,
        hasUnlinkedLine(jsonb.column),
        false,
      );
      const counts = new Map<string, number>();
      for (const row of rows) {
        for (const line of row.lines) {
          if (!isUnlinkedLine(line)) continue;
          counts.set(line.name, (counts.get(line.name) ?? 0) + 1);
        }
      }
      for (const [name, lines] of counts) {
        groups.push({ source: jsonb.source, name, lines });
      }
    }
    return groups;
  }

  async applyLinks(patches: readonly SupplyLinkPatch[]): Promise<number> {
    // source -> supplyId -> names: un solo UPDATE por (tabla, insumo) en vez
    // de un round-trip por cada texto distinto.
    const grouped = new Map<SupplyLineSource, Map<string, string[]>>();
    for (const patch of patches) {
      const perSupply =
        grouped.get(patch.source) ?? new Map<string, string[]>();
      const names = perSupply.get(patch.supplyId) ?? [];
      names.push(patch.name);
      perSupply.set(patch.supplyId, names);
      grouped.set(patch.source, perSupply);
    }

    let updated = 0;
    await this.db.transaction(async (tx) => {
      for (const [source, table] of LINE_TABLES) {
        for (const [supplyId, names] of grouped.get(source) ?? []) {
          const result = await tx
            .update(table)
            .set({ supplyId })
            .where(and(inArray(table.name, names), isNull(table.supplyId)));
          updated += result.rowCount ?? 0;
        }
      }

      for (const jsonb of JSONB_LINE_SOURCES) {
        const perSupply = grouped.get(jsonb.source);
        if (perSupply === undefined) continue;
        const supplyIdByName = new Map<string, string>();
        for (const [supplyId, names] of perSupply) {
          for (const name of names) supplyIdByName.set(name, supplyId);
        }
        // FOR UPDATE: el relink es read-modify-write del jsonb completo; sin
        // bloqueo, un save() concurrente del Container (que sobrescribe `lines`
        // entero) perdería líneas en silencio. El save() de Shipment no
        // reescribe `items` tras el insert, pero se bloquea igual por
        // coherencia. Solo se bloquean las filas que de verdad tienen algo que
        // enlazar.
        const rows = await jsonb.select(
          tx,
          hasUnlinkedLineNamed(jsonb.column, [...supplyIdByName.keys()]),
          true,
        );
        for (const row of rows) {
          const result = relinkSupplyLines(row.lines, supplyIdByName);
          if (result.relinked === 0) continue;
          await jsonb.update(tx, row.id, result.lines);
          updated += result.relinked;
        }
      }
    });
    return updated;
  }
}
