// F144: Barang Grup — komponen penyusun barang paket/bundling.
// language: TypeScript, file: src/ledger/item-bundles.service.ts
import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, dec, fmt, LedgerError } from "../ledger.js";
import { getItemRow } from "./inventory.service.js";

export interface BundleComponentInput {
  itemId?: string;
  componentItemId?: string;
  qty?: string | number;
  description?: string;
}

export async function listItemBundles(db: Queryable, companyId: string, itemId: string) {
  const parent = await getItemRow(db, companyId, itemId);
  const r = await db.query<{
    component_item_id: string;
    code: string;
    name: string;
    unit: string;
    qty: string;
    description: string;
  }>(
    `SELECT b.component_item_id, i.code, i.name, i.unit, b.qty, b.description
       FROM item_bundles b
       JOIN items i ON i.id = b.component_item_id
      WHERE b.company_id = $1 AND b.item_id = $2
      ORDER BY i.code`,
    [companyId, itemId],
  );
  return {
    itemId: parent.id,
    code: parent.code,
    name: parent.name,
    components: r.rows.map((x) => ({
      componentItemId: x.component_item_id,
      code: x.code,
      name: x.name,
      unit: x.unit,
      qty: fmt(dec(x.qty)),
      description: x.description,
    })),
  };
}

export async function setItemBundles(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  itemId: string,
  components: BundleComponentInput[],
) {
  const parent = await getItemRow(db, ctx.companyId, itemId);
  if (!Array.isArray(components) || components.length === 0) {
    throw new LedgerError("components required", 400);
  }
  const seen = new Set<string>();
  const rows: { componentItemId: string; qty: bigint; description: string }[] = [];
  for (const c of components) {
    const componentId = String(c.componentItemId ?? c.itemId ?? "").trim();
    if (!componentId) throw new LedgerError("componentItemId required", 400);
    if (componentId === parent.id) throw new LedgerError("Item cannot be its own component", 400);
    if (seen.has(componentId)) throw new LedgerError("Duplicate component", 400);
    seen.add(componentId);
    const comp = await getItemRow(db, ctx.companyId, componentId);
    const qty = dec(c.qty ?? 1);
    if (qty <= 0n) throw new LedgerError("qty must be positive", 400);
    rows.push({ componentItemId: comp.id, qty, description: String(c.description ?? "").trim() });
  }
  await db.query(`DELETE FROM item_bundles WHERE company_id = $1 AND item_id = $2`, [ctx.companyId, itemId]);
  for (const r of rows) {
    await db.query(
      `INSERT INTO item_bundles (id, company_id, item_id, component_item_id, qty, description)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [randomUUID(), ctx.companyId, itemId, r.componentItemId, fmt(r.qty), r.description],
    );
  }
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "UPDATE",
    entity: "item_bundle",
    entityId: itemId,
    detail: { components: rows.length },
  });
  return listItemBundles(db, ctx.companyId, itemId);
}

export async function deleteItemBundleComponent(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  itemId: string,
  componentItemId: string,
) {
  await getItemRow(db, ctx.companyId, itemId);
  const r = await db.query(
    `DELETE FROM item_bundles WHERE company_id = $1 AND item_id = $2 AND component_item_id = $3 RETURNING id`,
    [ctx.companyId, itemId, componentItemId],
  );
  if (!r.rows.length) throw new LedgerError("Bundle component not found", 404);
  return listItemBundles(db, ctx.companyId, itemId);
}
