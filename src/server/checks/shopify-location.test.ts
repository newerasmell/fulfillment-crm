import { beforeAll, describe, expect, it } from "vitest";
import { euTestGroup, euTestOrder } from "@/server/eushipments/test-fixtures";
import { systemDb } from "@/server/db/client";
import { linesNotStockedAt } from "@/server/stock/location-stock";
import { validateOrder } from "./validate";

const LOC_WAREHOUSE = "gid://shopify/Location/9101"; // the euShipments warehouse's Shopify location
const LOC_OTHER = "gid://shopify/Location/9102";

describe("check: Shopify would split the order and a line is not stocked at the warehouse's location (owner report 2026-12-08)", () => {
  let g: Awaited<ReturnType<typeof euTestGroup>>;
  let orderId: string;
  const links: string[] = [];
  const finding = async () =>
    (
      await validateOrder(g.accountId, orderId, { persist: false, connectionId: g.connection.id })
    ).findings.find((f) => f.code === "stock.shopify_location_not_stocked");
  const level = (i: number, locationGid: string) =>
    g.db.shopifyInventoryLevel.create({
      data: {
        accountId: g.accountId,
        storeId: g.store.id,
        variantLinkId: links[i]!,
        locationGid,
        inventoryItemGid: `gid://shopify/InventoryItem/940${i}`,
        available: 3,
        fetchedAt: new Date(),
      },
    });

  beforeAll(async () => {
    g = await euTestGroup("shopify-location");
    await g.db.store.update({ where: { id: g.store.id }, data: { writeBackMode: "LIVE" } });
    const { order, product } = await euTestOrder(g);
    orderId = order.id;
    const [first] = await g.db.orderLine.findMany({ where: { orderId } });
    await g.db.orderLine.create({
      data: {
        accountId: g.accountId,
        orderId,
        productId: product.id,
        sku: "SKU-B",
        title: "Second",
        quantity: 1,
        unitPrice: "0.00",
      },
    });
    for (const [i, title] of ["Sample", "Second"].entries())
      links.push(
        (
          await g.db.storeVariantLink.create({
            data: {
              accountId: g.accountId,
              storeId: g.store.id,
              shopifyVariantGid: `gid://shopify/ProductVariant/920${i}`,
              shopifyProductGid: `gid://shopify/Product/930${i}`,
              title,
              productId: product.id,
            },
          })
        ).id,
      );
    await g.db.orderLine.update({ where: { id: first!.id }, data: { variantLinkId: links[0] } });
    await g.db.orderLine.updateMany({
      where: { orderId, title: "Second" },
      data: { variantLinkId: links[1] },
    });
    const fetchedAt = new Date();
    for (const [gid, connectionId] of [
      [LOC_WAREHOUSE, g.connection.id],
      [LOC_OTHER, null],
    ] as const)
      await g.db.storeLocation.create({
        data: {
          accountId: g.accountId,
          storeId: g.store.id,
          shopifyLocationGid: gid,
          name: gid,
          connectionId,
          fetchedAt,
        },
      });
  });

  it("no level read yet: unknown, nothing said", async () => {
    expect(await finding()).toBeUndefined();
  });

  it("every line at one other location: Shopify fulfils there, no move, nothing said", async () => {
    await level(0, LOC_OTHER);
    await level(1, LOC_OTHER);
    expect(await finding()).toBeUndefined();
  });

  it("split (one line only elsewhere, the other only at the warehouse): a soft finding naming the line and the fix", async () => {
    await g.db.shopifyInventoryLevel.deleteMany({
      where: { variantLinkId: links[1], locationGid: LOC_OTHER },
    });
    await level(1, LOC_WAREHOUSE);
    const f = await finding();
    expect(f).toMatchObject({ severity: "soft", source: "stock" });
    expect(f!.message_bg).toContain("„Sample“ не е заведен в Shopify локацията");
    expect(f!.message_bg).not.toContain("Second");
    expect(f!.message_bg).toContain("„Активирай продуктите в тази локация“");
  });

  it("the level reads are scoped by account: another account sees no levels of this store", async () => {
    const lines = [{ variantLinkId: links[0]!, title: "Sample", sku: null }];
    expect(await linesNotStockedAt(systemDb(), g.accountId, g.store.id, LOC_WAREHOUSE, lines)).toHaveLength(
      1,
    );
    expect(await linesNotStockedAt(systemDb(), "other-account", g.store.id, LOC_WAREHOUSE, lines)).toEqual(
      [],
    );
  });

  it("activated at the warehouse's location: gone; a read-only store is never warned", async () => {
    await level(0, LOC_WAREHOUSE);
    expect(await finding()).toBeUndefined();
    await g.db.shopifyInventoryLevel.deleteMany({
      where: { variantLinkId: links[0], locationGid: LOC_WAREHOUSE },
    });
    await g.db.store.update({ where: { id: g.store.id }, data: { writeBackMode: "READ_ONLY" } });
    expect(await finding()).toBeUndefined();
  });
});
