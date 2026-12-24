import 'dotenv/config';
import type { RowDataPacket } from 'mysql2/promise';
import { closeMysqlPool, getMysqlPool } from '../db/mysql.js';
import { uuid } from '../auth/security.js';

const categories = ['Pizza', 'Burgers', 'Shawarma', 'Desserts', 'Beverages', 'Sides'];
const menu = [
  { code: 'DEMO-PIZZA', name: 'Classic Pizza', category: 'Pizza', price: 1_200 },
  { code: 'DEMO-BURGER', name: 'Classic Burger', category: 'Burgers', price: 650 },
  { code: 'DEMO-ZINGER', name: 'Zinger Burger', category: 'Burgers', price: 780 },
  { code: 'DEMO-SHAWARMA', name: 'Chicken Shawarma', category: 'Shawarma', price: 450 },
  { code: 'DEMO-KHEER', name: 'Kheer Cup', category: 'Desserts', price: 250 },
  { code: 'DEMO-GREEN-TEA', name: 'Green Tea', category: 'Beverages', price: 100 },
  { code: 'DEMO-FRIES', name: 'French Fries', category: 'Sides', price: 300 },
  { code: 'DEMO-SOFT-DRINK', name: 'Soft Drink', category: 'Beverages', price: 150 },
];

async function main() {
  const pool = getMysqlPool();
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [orgRows] = await connection.query<RowDataPacket[]>(
      "SELECT id FROM organizations WHERE code='imr' FOR UPDATE",
    );
    if (orgRows.length !== 1) throw new Error('Organization imr was not found exactly once.');
    const organizationId = String(orgRows[0]!.id);
    const [branchRows] = await connection.query<RowDataPacket[]>(
      'SELECT id FROM branches WHERE organization_id=? AND code=? FOR UPDATE',
      [organizationId, 'MAIN'],
    );
    if (branchRows.length !== 1) throw new Error('Branch MAIN was not found exactly once in imr.');
    const branchId = String(branchRows[0]!.id);
    const now = new Date();

    const categoryIds = new Map<string, string>();
    for (const [index, name] of categories.entries()) {
      const [found] = await connection.query<RowDataPacket[]>(
        'SELECT id FROM product_categories WHERE organization_id=? AND name=?',
        [organizationId, name],
      );
      let categoryId = found[0] ? String(found[0].id) : '';
      if (!categoryId) {
        categoryId = uuid();
        await connection.query(
          'INSERT INTO product_categories(id,organization_id,parent_id,name,sort_order,created_at,updated_at) VALUES(?,?,NULL,?,?,?,?)',
          [categoryId, organizationId, name, index + 1, now, now],
        );
      }
      categoryIds.set(name, categoryId);
    }

    let productsAdded = 0;
    let variantsAdded = 0;
    for (const item of menu) {
      const [found] = await connection.query<RowDataPacket[]>(
        'SELECT id FROM products WHERE organization_id=? AND code=?',
        [organizationId, item.code],
      );
      let productId = found[0] ? String(found[0].id) : '';
      if (!productId) {
        productId = uuid();
        await connection.query(
          `INSERT INTO products(id,organization_id,category_id,code,name,product_type,is_active,created_at,updated_at)
           VALUES(?,?,?,?,?,'non_inventory',1,?,?)`,
          [
            productId,
            organizationId,
            categoryIds.get(item.category),
            item.code,
            item.name,
            now,
            now,
          ],
        );
        productsAdded += 1;
      }
      const [variantRows] = await connection.query<RowDataPacket[]>(
        'SELECT id FROM product_variants WHERE organization_id=? AND code=?',
        [organizationId, `${item.code}-REG`],
      );
      if (!variantRows[0]) {
        await connection.query(
          `INSERT INTO product_variants(id,organization_id,product_id,code,name,price_minor,is_active,created_at,updated_at)
           VALUES(?,?,?,?,?,?,1,?,?)`,
          [
            uuid(),
            organizationId,
            productId,
            `${item.code}-REG`,
            'Regular',
            item.price * 100,
            now,
            now,
          ],
        );
        variantsAdded += 1;
      }
    }

    let tablesAdded = 0;
    for (let number = 1; number <= 10; number += 1) {
      const tableCode = `T${String(number).padStart(2, '0')}`;
      const [found] = await connection.query<RowDataPacket[]>(
        'SELECT id FROM dining_tables WHERE organization_id=? AND branch_id=? AND table_code=?',
        [organizationId, branchId, tableCode],
      );
      if (found[0]) continue;
      await connection.query(
        `INSERT INTO dining_tables(id,organization_id,branch_id,table_code,capacity,status,created_at,updated_at)
         VALUES(?,?,?,?,4,'active',?,?)`,
        [uuid(), organizationId, branchId, tableCode, now, now],
      );
      tablesAdded += 1;
    }
    await connection.commit();
    console.log(
      `Demo menu ready for imr/MAIN. Added ${productsAdded} products, ${variantsAdded} variants, and ${tablesAdded} tables. Existing records were kept. Demo products are non-inventory items; no stock was created.`,
    );
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
    await closeMysqlPool();
  }
}

main().catch((error: unknown) => {
  console.error(
    'Demo menu setup failed:',
    error instanceof Error ? error.message : 'Unknown error',
  );
  process.exitCode = 1;
});
