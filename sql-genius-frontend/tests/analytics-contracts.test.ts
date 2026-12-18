import test from 'node:test';
import assert from 'node:assert/strict';
import initSqlJs from 'sql.js';
import { ecommerceSchema } from '../src/data/schemas/ecommerce.ts';
import { ecommerceQueries } from '../src/data/queries/ecommerce-queries.ts';
import { financeSchema } from '../src/data/schemas/finance.ts';
import { financeQueries } from '../src/data/queries/finance-queries.ts';
import { healthcareSchema } from '../src/data/schemas/healthcare.ts';
import { healthcareQueries } from '../src/data/queries/healthcare-queries.ts';
import { socialSchema } from '../src/data/schemas/social.ts';
import { socialQueries } from '../src/data/queries/social-queries.ts';
import { saasSchema } from '../src/data/schemas/saas.ts';
import { generateLocalSQL } from '../src/lib/sql/local-generator.ts';
import { checkReadOnlyPolicy } from '../src/lib/sql/policy.ts';
import { saasQueries } from '../src/data/queries/saas-queries.ts';

test('fixture independently distinguishes lines, units, and parent fan-out',()=>{const items=ecommerceSchema.sampleData.order_items;const order7=items.filter(row=>row.order_id===7);assert.equal(order7.length,3);assert.equal(order7.reduce((sum,row)=>sum+Number(row.quantity),0),8);const order1=ecommerceSchema.sampleData.orders.find(row=>row.order_id===1)!;assert.equal(order1.total_amount,1329.98);assert.equal(order7.length * Number(order1.total_amount),3989.94,'joining one header value to three child rows triples it')});
test('corrected query language agrees with formulas',()=>{const ten=ecommerceQueries.find(q=>q.id==='ecom-010')!;assert.match(ten.sql,/SUM\(oi.quantity\)/);assert.match(ten.sql,/line_count/);const fourteen=ecommerceQueries.find(q=>q.id==='ecom-014')!;assert.doesNotMatch(`${fourteen.naturalLanguage} ${fourteen.description}`,/profit/i);assert.match(fourteen.sql,/SUM\(oi.quantity\)/);const churn=saasQueries.find(q=>q.id==='saas-006')!;assert.match(churn.sql,/No Activity History/);assert.doesNotMatch(churn.sql,/julianday\('now'\)/);const adoption=saasQueries.find(q=>q.id==='saas-007')!;assert.doesNotMatch(adoption.naturalLanguage,/rate/i);assert.match(saasQueries.find(q=>q.id==='saas-010')!.naturalLanguage,/distribution/i)});

for (const [schema, queries] of [
  [ecommerceSchema, ecommerceQueries],
  [financeSchema, financeQueries],
  [healthcareSchema, healthcareQueries],
  [saasSchema, saasQueries],
  [socialSchema, socialQueries],
] as const) {
  test(`${schema.id}: child foreign keys point to one parent`, () => {
    const references = schema.ddl.match(/FOREIGN KEY /g) ?? [];
    assert.equal(schema.relationships.length, references.length);
    for (const { from, to, type } of schema.relationships) {
      assert.equal(type, 'many-to-one', `${from.table}.${from.column}`);
      const parent = schema.tables.find(t => t.name === to.table);
      assert.ok(parent?.columns.some(c => c.name === to.column && c.primaryKey));
      const childDDL = schema.ddl.split(`CREATE TABLE ${from.table} (`)[1].split(');')[0];
      assert.ok(childDDL.includes(`FOREIGN KEY (${from.column}) REFERENCES ${to.table}(${to.column})`));
    }
  });

  test(`${schema.id}: every reviewed question selects executable, read-only SQL`, async () => {
    const SQL = await initSqlJs();
    const db = new SQL.Database();
    try {
      db.exec(schema.ddl);
      for (const [table, rows] of Object.entries(schema.sampleData)) {
        for (const row of rows) {
          const columns = Object.keys(row);
          const stmt = db.prepare(`INSERT INTO ${table} (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`);
          try { stmt.run(columns.map(c => row[c])); } finally { stmt.free(); }
        }
      }
      for (const query of queries) {
        const result = generateLocalSQL(query.naturalLanguage, schema, queries);
        assert.equal(result.kind, 'supported', query.id);
        assert.equal(result.sql, query.sql, query.id);
        assert.equal(checkReadOnlyPolicy(query.sql).accepted, true, query.id);
        assert.doesNotThrow(() => db.exec(query.sql), query.id);
      }

      const rowsFor = (id: string) => {
        const query = queries.find(q => q.id === id)!;
        const [result] = db.exec(query.sql);
        assert.ok(result, id);
        return result.values.map(row => Object.fromEntries(result.columns.map((name, i) => [name, row[i]])));
      };
      if (schema.id === 'finance') {
        assert.equal(rowsFor('fin-001').length, schema.sampleData.accounts.length);
        const risk = rowsFor('fin-006');
        for (const customer of rowsFor('fin-003')) {
          const row = risk.find(r => r.customer_id === customer.customer_id)!;
          assert.equal(row.total_balance, customer.total_balance);
          assert.equal(row.account_count, customer.account_count);
        }
        assert.equal(risk.find(r => r.customer_id === 1)?.transaction_count, 3);
        assert.equal(risk.find(r => r.customer_id === 3)?.flagged_transactions, 1);
        const cash = rowsFor('fin-007');
        assert.equal(cash.length, schema.sampleData.accounts.length);
        assert.equal(cash.find(r => r.account_id === 5)?.net_flow, 0);
      }
      if (schema.id === 'healthcare') {
        const visits = rowsFor('health-006');
        assert.deepEqual(visits.map(r => r.patient_id).sort(), [1, 2, 5]);
        const cardiology = rowsFor('health-007').find(r => r.department === 'Cardiology');
        assert.equal(cardiology?.doctor_count, 1);
        assert.equal(cardiology?.total_appointments, 2);
        assert.equal(rowsFor('health-008')[0].prescription_count, 2);
      }
    } finally {
      db.close();
    }
  });
}

test('fuzzy selection cannot silently replace a date, quantity, negation or missing metric', () => {
  const dated = saasQueries.find(q => q.id === 'saas-006')!.naturalLanguage.replace('2024-07-01', '2024-07-15');
  assert.equal(generateLocalSQL(dated, saasSchema, saasQueries).kind, 'clarification');
  for (const question of [
    'Show me the 3 most expensive products',
    'Find products with no reviews',
    'Who are the best customers after 2024-06-12?',
  ]) {
    const result = generateLocalSQL(question, ecommerceSchema, ecommerceQueries);
    assert.equal(result.kind, 'clarification');
    assert.deepEqual(result.options, []);
  }
  assert.equal(generateLocalSQL('Best customers by profit', ecommerceSchema, ecommerceQueries).kind, 'unsupported');
  assert.equal(generateLocalSQL('Predict churn', saasSchema, saasQueries).kind, 'unsupported');
});
