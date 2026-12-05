import { eq, sql } from 'drizzle-orm';
import { createDb, Db } from '../../../../shared/db';
import { containersTable, suppliesTable } from './schema';
import {
  needItemsTable,
  needsTable,
} from '../../../needs/infrastructure/drizzle/schema';
import {
  offerItemsTable,
  offersTable,
} from '../../../offers/infrastructure/drizzle/schema';
import {
  donationIntakeLinesTable,
  donationIntakesTable,
} from '../../../offers/infrastructure/drizzle/donation-intake-schema';
import {
  resourceItemsTable,
  resourcesTable,
} from '../../../resources/infrastructure/drizzle/schema';
import { shipmentsTable } from '../../../logistics/infrastructure/drizzle/schema';
import { DrizzleSupplyLinkBackfillRepository } from './drizzle-supply-link-backfill.repository';
import { DrizzleSupplyCatalogReadModel } from './drizzle-supply-catalog.read-model';
import { BackfillSupplyLinks } from '../../application/backfill-supply-links';
import type { SupplyLineSnapshot } from '@globalemergency/warehouse-core/kernel';
import type { Pool } from 'pg';

const URL =
  process.env.DATABASE_URL ??
  'postgres://reliefhub:reliefhub@localhost:5433/reliefhub';

const EM = '55555555-5555-4555-8555-555555555555';
const USER = '77777777-7777-4777-8777-777777777777';
const SUPPLY_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SUPPLY_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const NEED = '11111111-2222-4333-8444-555555555501';
const OFFER = '11111111-2222-4333-8444-555555555502';
const RESOURCE = '11111111-2222-4333-8444-555555555503';
const INTAKE = '11111111-2222-4333-8444-555555555504';
const CONTAINER = '11111111-2222-4333-8444-555555555505';
const SHIPMENT = '11111111-2222-4333-8444-555555555506';
const ORIGIN = '11111111-2222-4333-8444-555555555507';
const DEST = '11111111-2222-4333-8444-555555555508';

const NOW = new Date('2026-07-01T00:00:00.000Z');

function containerLine(
  name: string,
  supplyId: string | null,
): SupplyLineSnapshot {
  return {
    name,
    quantity: 1,
    unit: null,
    category: 'water',
    supplyId,
    presentation: null,
    expiresAt: null,
  };
}

/**
 * Carga suelta de una expedición legacy (#317), tal y como quedó persistida
 * antes de que existiera `supplyId`: la primera línea ni siquiera tiene la
 * clave; la segunda la tiene a null; la tercera ya está enlazada a mano (con
 * un texto que casaría con OTRO insumo, para probar que nunca se pisa).
 */
function legacyShipmentItems(): SupplyLineSnapshot[] {
  return [
    {
      name: 'AGUA Potable',
      quantity: 10,
      unit: 'garrafas',
      category: 'water',
    } as unknown as SupplyLineSnapshot,
    {
      name: 'Harina PAN',
      quantity: 4,
      unit: 'kg',
      category: 'food',
      supplyId: null,
      presentation: 'paquete 1kg',
      expiresAt: null,
    },
    {
      name: 'AGUA Potable',
      quantity: 2,
      unit: null,
      category: 'water',
      supplyId: SUPPLY_B,
      presentation: null,
      expiresAt: null,
    },
  ];
}

async function readShipment(db: Db) {
  const [row] = await db
    .select({
      items: shipmentsTable.items,
      updatedAt: shipmentsTable.updatedAt,
    })
    .from(shipmentsTable)
    .where(eq(shipmentsTable.id, SHIPMENT));
  return row;
}

describe('DrizzleSupplyLinkBackfillRepository (integration)', () => {
  let db: Db;
  let pool: Pool;
  let repo: DrizzleSupplyLinkBackfillRepository;

  beforeAll(() => {
    ({ db, pool } = createDb(URL));
    repo = new DrizzleSupplyLinkBackfillRepository(db);
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await db.delete(needItemsTable);
    await db.delete(needsTable);
    await db.delete(offerItemsTable);
    await db.delete(offersTable);
    await db.delete(donationIntakeLinesTable);
    await db.delete(donationIntakesTable);
    await db.delete(resourceItemsTable);
    await db.delete(resourcesTable);
    await db.delete(containersTable);
    await db.delete(shipmentsTable);
    await db.delete(suppliesTable);

    await db.insert(suppliesTable).values([
      {
        id: SUPPLY_A,
        code: 'INS-9001',
        name: 'Agua potable',
        categorySlug: 'water',
        createdAt: NOW,
        updatedAt: NOW,
      },
      {
        id: SUPPLY_B,
        code: 'INS-9002',
        name: 'Harina de maíz',
        categorySlug: 'food',
        createdAt: NOW,
        updatedAt: NOW,
      },
    ]);

    await db.insert(needsTable).values({
      id: NEED,
      emergencyId: EM,
      title: 'Necesidad test',
      address: 'Calle 1',
      latitude: 0,
      longitude: 0,
      priority: 'high',
      requesterUserId: USER,
      status: 'published',
      createdAt: NOW,
    });
    await db.insert(needItemsTable).values([
      {
        id: '21111111-2222-4333-8444-555555555511',
        needId: NEED,
        name: 'AGUA Potable',
        quantity: 3,
        category: 'water',
      },
      {
        id: '21111111-2222-4333-8444-555555555512',
        needId: NEED,
        name: 'AGUA Potable',
        quantity: 1,
        category: 'water',
      },
      // Enlace manual previo: el backfill NUNCA debe tocarlo.
      {
        id: '21111111-2222-4333-8444-555555555513',
        needId: NEED,
        name: 'AGUA Potable',
        quantity: 2,
        category: 'water',
        supplyId: SUPPLY_B,
      },
    ]);

    await db.insert(offersTable).values({
      id: OFFER,
      emergencyId: EM,
      donorUserId: USER,
      address: 'Calle 2',
      latitude: 0,
      longitude: 0,
      status: 'pending',
      createdAt: NOW,
      updatedAt: NOW,
    });
    await db.insert(offerItemsTable).values({
      id: '21111111-2222-4333-8444-555555555521',
      offerId: OFFER,
      name: 'agua embotellada',
      quantity: 5,
      category: 'water',
    });

    await db.insert(resourcesTable).values({
      id: RESOURCE,
      emergencyId: EM,
      type: 'collection_point',
      name: 'Punto test',
      address: 'Calle 3',
      latitude: 0,
      longitude: 0,
      ownerUserId: USER,
      verificationLevel: 'unverified',
      publicStatus: 'published',
      createdAt: NOW,
    });
    await db.insert(resourceItemsTable).values({
      id: '21111111-2222-4333-8444-555555555531',
      resourceId: RESOURCE,
      name: 'Harina PAN',
      quantity: 7,
      category: 'food',
    });

    await db.insert(donationIntakesTable).values({
      id: INTAKE,
      emergencyId: EM,
      targetResourceId: RESOURCE,
      intakeCode: 'DON-0001',
      status: 'pending',
      donorName: 'Donante test',
      donorPhone: '+58 412 0000000',
      contactNormalized: 'donante-test',
      createdAt: NOW,
      updatedAt: NOW,
    });
    await db.insert(donationIntakeLinesTable).values({
      id: '21111111-2222-4333-8444-555555555541',
      intakeId: INTAKE,
      name: 'AGUA Potable',
      quantity: 2,
      category: 'water',
    });

    await db.insert(containersTable).values({
      id: CONTAINER,
      emergencyId: EM,
      code: 'CAJ-0001',
      type: 'box',
      lines: [
        containerLine('AGUA Potable', null),
        containerLine('Harina PAN', null),
        containerLine('Pañales', SUPPLY_B),
      ],
      status: 'open',
      createdAt: NOW,
      updatedAt: NOW,
    });

    // Expedición ya entregada (estado terminal): se enlaza igual, como los
    // contenedores sellados — el soft-link es metadato de catálogo.
    await db.insert(shipmentsTable).values({
      id: SHIPMENT,
      code: 'EXP-0001',
      emergencyId: EM,
      originResourceId: ORIGIN,
      destinationResourceId: DEST,
      items: legacyShipmentItems(),
      containerIds: [],
      status: 'delivered',
      createdAt: NOW,
      updatedAt: NOW,
    });
  });

  it('listUnlinked agrupa por texto crudo y fuente, ignorando las líneas ya enlazadas', async () => {
    const groups = await repo.listUnlinked();

    expect(groups).toEqual(
      expect.arrayContaining([
        { source: 'need_items', name: 'AGUA Potable', lines: 2 },
        { source: 'offer_items', name: 'agua embotellada', lines: 1 },
        { source: 'resource_items', name: 'Harina PAN', lines: 1 },
        { source: 'donation_intake_lines', name: 'AGUA Potable', lines: 1 },
        { source: 'container_lines', name: 'AGUA Potable', lines: 1 },
        { source: 'container_lines', name: 'Harina PAN', lines: 1 },
        { source: 'shipment_items', name: 'AGUA Potable', lines: 1 },
        { source: 'shipment_items', name: 'Harina PAN', lines: 1 },
      ]),
    );
    // Las líneas jsonb ya enlazadas (contenedor y expedición) y la need_item
    // manual no aparecen.
    expect(groups).toHaveLength(8);
  });

  it('applyLinks enlaza solo supply_id nulos por (fuente, texto exacto), incluidas las líneas jsonb', async () => {
    const updated = await repo.applyLinks([
      { source: 'need_items', name: 'AGUA Potable', supplyId: SUPPLY_A },
      { source: 'offer_items', name: 'agua embotellada', supplyId: SUPPLY_A },
      {
        source: 'donation_intake_lines',
        name: 'AGUA Potable',
        supplyId: SUPPLY_A,
      },
      { source: 'container_lines', name: 'AGUA Potable', supplyId: SUPPLY_A },
    ]);

    // 2 need_items + 1 offer_item + 1 intake_line + 1 línea de contenedor.
    expect(updated).toBe(5);

    const needLines = await db
      .select({
        supplyId: needItemsTable.supplyId,
        quantity: needItemsTable.quantity,
      })
      .from(needItemsTable);
    expect(
      needLines.filter((l) => l.supplyId === SUPPLY_A).map((l) => l.quantity),
    ).toEqual(expect.arrayContaining([3, 1]));
    // El enlace manual a SUPPLY_B sobrevive.
    expect(needLines.find((l) => l.quantity === 2)?.supplyId).toBe(SUPPLY_B);

    // resource_items no estaba en los parches: sigue sin enlazar.
    const [resourceLine] = await db
      .select({ supplyId: resourceItemsTable.supplyId })
      .from(resourceItemsTable);
    expect(resourceLine.supplyId).toBeNull();

    const [container] = await db
      .select({ lines: containersTable.lines })
      .from(containersTable)
      .where(eq(containersTable.id, CONTAINER));
    expect(container.lines).toEqual([
      expect.objectContaining({ name: 'AGUA Potable', supplyId: SUPPLY_A }),
      expect.objectContaining({ name: 'Harina PAN', supplyId: null }),
      expect.objectContaining({ name: 'Pañales', supplyId: SUPPLY_B }),
    ]);
  });

  it('re-ejecutar los mismos parches no actualiza nada (idempotencia)', async () => {
    const patches = [
      {
        source: 'need_items' as const,
        name: 'AGUA Potable',
        supplyId: SUPPLY_A,
      },
      {
        source: 'container_lines' as const,
        name: 'AGUA Potable',
        supplyId: SUPPLY_A,
      },
    ];

    const first = await repo.applyLinks(patches);
    const second = await repo.applyLinks(patches);

    expect(first).toBe(3);
    expect(second).toBe(0);
  });

  it('applyLinks enlaza la carga suelta legacy de expediciones sin tocar el resto del jsonb', async () => {
    const updated = await repo.applyLinks([
      { source: 'shipment_items', name: 'AGUA Potable', supplyId: SUPPLY_A },
      { source: 'shipment_items', name: 'Harina PAN', supplyId: SUPPLY_B },
    ]);

    // Línea sin clave supplyId + línea con supplyId null; la manual no cuenta.
    expect(updated).toBe(2);

    const shipment = await readShipment(db);
    const [legacy, nullLinked, manual] = legacyShipmentItems();
    // Solo cambia supplyId: name/quantity/unit/presentation intactos.
    expect(shipment.items).toEqual([
      { ...legacy, supplyId: SUPPLY_A },
      { ...nullLinked, supplyId: SUPPLY_B },
      manual,
    ]);
    expect(shipment.updatedAt.getTime()).toBeGreaterThan(NOW.getTime());

    // Los parches de expediciones no se filtran a otras fuentes.
    const [container] = await db
      .select({ lines: containersTable.lines })
      .from(containersTable)
      .where(eq(containersTable.id, CONTAINER));
    expect(container.lines[0].supplyId).toBeNull();
  });

  it('re-ejecutar sobre expediciones no actualiza nada y deja el jsonb idéntico', async () => {
    const patches = [
      {
        source: 'shipment_items' as const,
        name: 'AGUA Potable',
        supplyId: SUPPLY_A,
      },
    ];

    const first = await repo.applyLinks(patches);
    const afterFirst = await readShipment(db);
    const second = await repo.applyLinks(patches);
    const afterSecond = await readShipment(db);

    expect(first).toBe(1);
    expect(second).toBe(0);
    expect(afterSecond.items).toEqual(afterFirst.items);
    // Sin escritura: ni siquiera se toca updated_at.
    expect(afterSecond.updatedAt).toEqual(afterFirst.updatedAt);
    // El enlace manual previo sobrevive a ambas ejecuciones.
    expect(afterSecond.items[2].supplyId).toBe(SUPPLY_B);
  });

  it('BackfillSupplyLinks de punta a punta: la segunda ejecución informa 0 enlaces y no cambia nada', async () => {
    const backfill = new BackfillSupplyLinks(
      new DrizzleSupplyCatalogReadModel(db),
      repo,
    );

    const before = await backfill.report();
    expect(before.pendingLines).toBeGreaterThan(0);

    const first = await backfill.execute();
    const afterFirst = await readShipment(db);
    const second = await backfill.execute();
    const afterSecond = await readShipment(db);

    // 'AGUA Potable' casa con 'Agua potable' (SUPPLY_A) por normalización.
    expect(afterFirst.items[0].supplyId).toBe(SUPPLY_A);
    expect(afterFirst.items[2].supplyId).toBe(SUPPLY_B);
    expect(first.linkedLines).toBeGreaterThan(0);
    expect(second.linkedLines).toBe(0);
    expect(afterSecond.items).toEqual(afterFirst.items);
    expect(afterSecond.updatedAt).toEqual(afterFirst.updatedAt);

    // 'Harina PAN' no casa con 'Harina de maíz': queda en el informe como
    // pendiente de alias, con la expedición entre sus fuentes.
    expect(afterSecond.items[1].supplyId).toBeNull();
    const after = await backfill.report();
    expect(after.pendingLines).toBe(0);
    const harina = after.unmatched.find((g) => g.name === 'Harina PAN');
    expect(harina?.sources).toContain('shipment_items');
  });
  it('ignora expediciones con items legacy que no son un array de objetos', async () => {
    // 0034 solo reescribió `items` cuando era un array: un valor escalar u
    // objeto, o elementos que no son objetos, no deben tumbar el backfill.
    await db.execute(sql`
      INSERT INTO shipments (id, code, emergency_id, origin_resource_id,
        destination_resource_id, items, container_ids, status, created_at,
        updated_at)
      VALUES
        ('11111111-2222-4333-8444-555555555509', 'EXP-0002', ${EM}, ${ORIGIN},
          ${DEST}, '{}'::jsonb, '{}', 'delivered', ${NOW}, ${NOW}),
        ('11111111-2222-4333-8444-555555555510', 'EXP-0003', ${EM}, ${ORIGIN},
          ${DEST}, '["texto suelto", 3]'::jsonb, '{}', 'delivered', ${NOW},
          ${NOW})
    `);

    const groups = await repo.listUnlinked();
    expect(groups.filter((g) => g.source === 'shipment_items')).toHaveLength(2);

    const updated = await repo.applyLinks([
      { source: 'shipment_items', name: 'Harina PAN', supplyId: SUPPLY_B },
    ]);
    expect(updated).toBe(1);
  });
  it('reenlaza una expedición que mezcla una línea válida con elementos null', async () => {
    // El EXISTS la selecciona por la línea válida; el relink debe saltar el
    // null en vez de lanzar y revertir toda la ejecución (#460).
    await db.execute(sql`
      INSERT INTO shipments (id, code, emergency_id, origin_resource_id,
        destination_resource_id, items, container_ids, status, created_at,
        updated_at)
      VALUES ('11111111-2222-4333-8444-555555555511', 'EXP-0004', ${EM},
        ${ORIGIN}, ${DEST},
        '[null, {"name": "Leche en polvo", "quantity": 1, "unit": "kg", "category": "food"}]'::jsonb,
        '{}', 'delivered', ${NOW}, ${NOW})
    `);

    const updated = await repo.applyLinks([
      { source: 'shipment_items', name: 'Leche en polvo', supplyId: SUPPLY_A },
    ]);

    expect(updated).toBe(1);
    const [row] = await db
      .select({ items: shipmentsTable.items })
      .from(shipmentsTable)
      .where(eq(shipmentsTable.id, '11111111-2222-4333-8444-555555555511'));
    expect(row.items[0]).toBeNull();
    expect(row.items[1].supplyId).toBe(SUPPLY_A);
  });
});
