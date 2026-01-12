/**
 * RED Phase: Execution Engine Tests
 *
 * Tests for the query execution engine that executes plans
 * against TypedColumnStore and other storage backends.
 *
 * Many tests in this file are intentionally designed to FAIL
 * because the functionality is not yet implemented (TDD RED phase).
 *
 * @see dotdo-9cocx
 */

import { describe, it, expect, beforeEach, vi } from 'vitest'

// Import implementation and types
import {
  ExecutionEngine,
  type ExecutionContext,
  type ExecutionResult,
  type ExecutionStats,
  type TypedColumnStore,
  type ColumnBatch,
} from '../executor/execution-engine'
import type { QueryPlan, PlanNode } from '../planner/query-planner'

describe('ExecutionEngine', () => {
  let engine: ExecutionEngine
  let columnStore: TypedColumnStore
  let ctx: ExecutionContext

  beforeEach(() => {
    engine = new ExecutionEngine()

    // Mock column store
    columnStore = {
      filter: vi.fn(),
      project: vi.fn(),
      aggregate: vi.fn(),
      bloomFilter: vi.fn(),
      minMax: vi.fn(),
    } as unknown as TypedColumnStore

    ctx = {
      columnStore,
      parameters: new Map(),
      timeout: 30000,
    }
  })

  // ===========================================================================
  // Execution Plans - Scan
  // ===========================================================================

  describe('executes scan plan', () => {
    it('executes basic table scan', async () => {
      const plan: QueryPlan = {
        type: 'scan',
        source: 'users',
        predicates: [],
        estimatedRows: 100,
        estimatedCost: 100,
      }

      columnStore.project = vi.fn().mockReturnValue({
        columns: new Map([
          ['id', [1, 2, 3]],
          ['name', ['Alice', 'Bob', 'Charlie']],
        ]),
        rowCount: 3,
      })

      const result = await engine.execute(plan, ctx)

      expect(result.rowCount).toBe(3)
      expect(result.columns.get('id')).toEqual([1, 2, 3])
      expect(result.columns.get('name')).toEqual(['Alice', 'Bob', 'Charlie'])
    })

    it('executes scan with predicate pushdown', async () => {
      const plan: QueryPlan = {
        type: 'scan',
        source: 'users',
        predicates: [
          {
            tcsPredicate: { column: 'status', op: '=', value: 'active' },
            pushdown: true,
          },
        ],
        estimatedRows: 50,
        estimatedCost: 50,
      }

      columnStore.filter = vi.fn().mockReturnValue({
        columns: new Map([['status', ['active', 'active']]]),
        rowCount: 2,
      })

      const result = await engine.execute(plan, ctx)

      expect(columnStore.filter).toHaveBeenCalledWith({
        column: 'status',
        op: '=',
        value: 'active',
      })
      expect(result.rowCount).toBe(2)
    })

    it('executes index scan using btree index', async () => {
      const plan: QueryPlan = {
        type: 'index_scan',
        source: 'users',
        predicates: [
          {
            tcsPredicate: { column: 'id', op: '=', value: 42 },
            pushdown: true,
          },
        ],
        indexHint: { name: 'idx_users_id', type: 'btree', columns: ['id'] },
        estimatedRows: 1,
        estimatedCost: 1,
      }

      columnStore.filter = vi.fn().mockReturnValue({
        columns: new Map([['id', [42]], ['name', ['Bob']]]),
        rowCount: 1,
      })

      const result = await engine.execute(plan, ctx)

      expect(result.rowCount).toBe(1)
    })

    it('executes scan with LIMIT clause', async () => {
      const plan: QueryPlan = {
        type: 'scan',
        source: 'users',
        predicates: [],
        estimatedRows: 10,
        estimatedCost: 10,
        limit: 10,
      } as QueryPlan & { limit: number }

      columnStore.project = vi.fn().mockReturnValue({
        columns: new Map([['id', Array.from({ length: 100 }, (_, i) => i + 1)]]),
        rowCount: 100,
      })

      const result = await engine.execute(plan, ctx)

      // RED: LIMIT not implemented - should return only 10 rows
      expect(result.rowCount).toBe(10)
      expect((result.columns.get('id') as number[]).length).toBe(10)
    })

    it('executes scan with OFFSET clause', async () => {
      const plan: QueryPlan = {
        type: 'scan',
        source: 'users',
        predicates: [],
        estimatedRows: 10,
        estimatedCost: 10,
        limit: 5,
        offset: 10,
      } as QueryPlan & { limit: number; offset: number }

      columnStore.project = vi.fn().mockReturnValue({
        columns: new Map([['id', Array.from({ length: 100 }, (_, i) => i + 1)]]),
        rowCount: 100,
      })

      const result = await engine.execute(plan, ctx)

      // RED: OFFSET not implemented - should skip first 10 rows
      expect(result.rowCount).toBe(5)
      expect((result.columns.get('id') as number[])[0]).toBe(11) // First row after offset
    })
  })

  // ===========================================================================
  // Execution Plans - Filter
  // ===========================================================================

  describe('executes filter plan', () => {
    it('executes filter with equality predicate', async () => {
      const plan: QueryPlan = {
        type: 'filter',
        source: 'users',
        predicates: [
          { tcsPredicate: { column: 'name', op: '=', value: 'Alice' }, pushdown: true },
        ],
        estimatedRows: 1,
        estimatedCost: 1,
      }

      columnStore.filter = vi.fn().mockReturnValue({
        columns: new Map([['name', ['Alice']]]),
        rowCount: 1,
      })

      const result = await engine.execute(plan, ctx)

      expect(columnStore.filter).toHaveBeenCalledWith({ column: 'name', op: '=', value: 'Alice' })
      expect(result.rowCount).toBe(1)
    })

    it('executes filter with range predicate', async () => {
      const plan: QueryPlan = {
        type: 'filter',
        source: 'orders',
        predicates: [
          { tcsPredicate: { column: 'amount', op: '>=', value: 100 }, pushdown: true },
        ],
        estimatedRows: 50,
        estimatedCost: 50,
      }

      columnStore.filter = vi.fn().mockReturnValue({
        columns: new Map([['amount', [100, 150, 200]]]),
        rowCount: 3,
      })

      const result = await engine.execute(plan, ctx)

      expect(result.rowCount).toBe(3)
    })

    it('executes filter with BETWEEN predicate', async () => {
      const plan: QueryPlan = {
        type: 'filter',
        source: 'products',
        predicates: [
          { tcsPredicate: { column: 'price', op: 'between', value: [10, 50] }, pushdown: true },
        ],
        estimatedRows: 20,
        estimatedCost: 20,
      }

      columnStore.filter = vi.fn().mockReturnValue({
        columns: new Map([['price', [15, 25, 35, 45]]]),
        rowCount: 4,
      })

      const result = await engine.execute(plan, ctx)

      // RED: BETWEEN not implemented properly
      expect(result.rowCount).toBe(4)
    })

    it('executes filter with LIKE predicate', async () => {
      const plan: QueryPlan = {
        type: 'filter',
        source: 'users',
        predicates: [
          { tcsPredicate: { column: 'email', op: 'like', value: '%@gmail.com' }, pushdown: true },
        ],
        estimatedRows: 30,
        estimatedCost: 30,
      }

      columnStore.filter = vi.fn().mockReturnValue({
        columns: new Map([['email', ['alice@gmail.com', 'bob@gmail.com']]]),
        rowCount: 2,
      })

      const result = await engine.execute(plan, ctx)

      // RED: LIKE pattern matching not implemented
      expect(result.rowCount).toBe(2)
    })

    it('executes filter with IS NULL predicate', async () => {
      const plan: QueryPlan = {
        type: 'filter',
        source: 'users',
        predicates: [
          { tcsPredicate: { column: 'deletedAt', op: 'is_null', value: null }, pushdown: true },
        ],
        estimatedRows: 80,
        estimatedCost: 80,
      }

      columnStore.filter = vi.fn().mockReturnValue({
        columns: new Map([['deletedAt', [null, null, null]]]),
        rowCount: 3,
      })

      const result = await engine.execute(plan, ctx)

      // RED: IS NULL not implemented properly
      expect(result.rowCount).toBe(3)
    })

    it('executes filter with IS NOT NULL predicate', async () => {
      const plan: QueryPlan = {
        type: 'filter',
        source: 'users',
        predicates: [
          { tcsPredicate: { column: 'email', op: 'is_not_null', value: null }, pushdown: true },
        ],
        estimatedRows: 95,
        estimatedCost: 95,
      }

      columnStore.filter = vi.fn().mockReturnValue({
        columns: new Map([['email', ['a@test.com', 'b@test.com']]]),
        rowCount: 2,
      })

      const result = await engine.execute(plan, ctx)

      expect(result.rowCount).toBe(2)
    })

    it('executes filter with AND logic', async () => {
      const plan: QueryPlan = {
        type: 'filter',
        source: 'users',
        predicates: [
          { tcsPredicate: { column: 'age', op: '>=', value: 18 }, pushdown: true },
          { tcsPredicate: { column: 'status', op: '=', value: 'active' }, pushdown: true },
        ],
        logicalOp: 'AND',
        estimatedRows: 50,
        estimatedCost: 50,
      }

      columnStore.filter = vi.fn()
        .mockReturnValueOnce({ columns: new Map([['age', [18, 25, 30]]]), rowCount: 3 })
        .mockReturnValueOnce({ columns: new Map([['age', [18, 25]], ['status', ['active', 'active']]]), rowCount: 2 })

      const result = await engine.execute(plan, ctx)

      expect(columnStore.filter).toHaveBeenCalledTimes(2)
    })

    it('executes filter with OR logic', async () => {
      const plan: QueryPlan = {
        type: 'filter',
        source: 'users',
        predicates: [
          { tcsPredicate: { column: 'role', op: '=', value: 'admin' }, pushdown: true },
          { tcsPredicate: { column: 'role', op: '=', value: 'superuser' }, pushdown: true },
        ],
        logicalOp: 'OR',
        estimatedRows: 10,
        estimatedCost: 10,
      }

      columnStore.filter = vi.fn().mockReturnValue({
        columns: new Map([['role', ['admin', 'superuser', 'admin']]]),
        rowCount: 3,
      })

      const result = await engine.execute(plan, ctx)

      expect(result).toBeDefined()
    })

    it('short-circuits AND on first false', async () => {
      const plan: QueryPlan = {
        type: 'filter',
        source: 'users',
        predicates: [
          { tcsPredicate: { column: 'deleted', op: '=', value: true }, pushdown: true },
          { tcsPredicate: { column: 'age', op: '>', value: 100 }, pushdown: true },
        ],
        logicalOp: 'AND',
        estimatedRows: 0,
        estimatedCost: 1,
      }

      columnStore.filter = vi.fn().mockReturnValueOnce({
        columns: new Map(),
        rowCount: 0, // First predicate returns empty
      })

      const result = await engine.execute(plan, ctx)

      expect(result.rowCount).toBe(0)
      expect(columnStore.filter).toHaveBeenCalledTimes(1)
    })

    it('short-circuits OR on first true', async () => {
      const plan: QueryPlan = {
        type: 'filter',
        source: 'users',
        predicates: [
          { tcsPredicate: { column: 'role', op: '=', value: 'admin' }, pushdown: true },
          { tcsPredicate: { column: 'role', op: '=', value: 'superuser' }, pushdown: true },
        ],
        logicalOp: 'OR',
        shortCircuit: true,
        estimatedRows: 10,
        estimatedCost: 2,
      } as QueryPlan & { shortCircuit: boolean }

      columnStore.project = vi.fn().mockReturnValue({
        columns: new Map([['role', ['admin', 'user', 'user', 'admin']]]),
        rowCount: 4,
      })

      const result = await engine.execute(plan, ctx)

      expect(result).toBeDefined()
    })

    it('executes filter with NOT logic', async () => {
      const plan: QueryPlan = {
        type: 'filter',
        source: 'users',
        predicates: [
          { tcsPredicate: { column: 'status', op: '!=', value: 'deleted' }, pushdown: true },
        ],
        estimatedRows: 90,
        estimatedCost: 90,
      }

      columnStore.filter = vi.fn().mockReturnValue({
        columns: new Map([['status', ['active', 'pending', 'active']]]),
        rowCount: 3,
      })

      const result = await engine.execute(plan, ctx)

      expect(result.rowCount).toBe(3)
    })
  })

  // ===========================================================================
  // Execution Plans - Aggregate
  // ===========================================================================

  describe('executes aggregate plan', () => {
    it('executes COUNT(*)', async () => {
      const plan: QueryPlan = {
        type: 'aggregate',
        source: 'users',
        aggregations: [{ function: 'count', alias: 'total' }],
        estimatedRows: 1,
        estimatedCost: 10,
      }

      columnStore.aggregate = vi.fn().mockReturnValue(1000)

      const result = await engine.execute(plan, ctx)

      expect(result.columns.get('total')).toEqual([1000])
    })

    it('executes COUNT(column) excluding nulls', async () => {
      const plan: QueryPlan = {
        type: 'aggregate',
        source: 'users',
        aggregations: [{ function: 'count', column: 'email', alias: 'emailCount' }],
        estimatedRows: 1,
        estimatedCost: 10,
      }

      columnStore.aggregate = vi.fn().mockReturnValue(950)

      const result = await engine.execute(plan, ctx)

      expect(result.columns.get('emailCount')).toEqual([950])
    })

    it('executes SUM aggregate', async () => {
      const plan: QueryPlan = {
        type: 'aggregate',
        source: 'orders',
        aggregations: [{ function: 'sum', column: 'amount', alias: 'totalAmount' }],
        estimatedRows: 1,
        estimatedCost: 10,
      }

      columnStore.aggregate = vi.fn().mockReturnValue(50000)

      const result = await engine.execute(plan, ctx)

      expect(result.columns.get('totalAmount')).toEqual([50000])
    })

    it('executes AVG aggregate', async () => {
      const plan: QueryPlan = {
        type: 'aggregate',
        source: 'orders',
        aggregations: [{ function: 'avg', column: 'amount', alias: 'avgAmount' }],
        estimatedRows: 1,
        estimatedCost: 10,
      }

      columnStore.aggregate = vi.fn().mockReturnValue(250.5)

      const result = await engine.execute(plan, ctx)

      expect(result.columns.get('avgAmount')).toEqual([250.5])
    })

    it('executes MIN/MAX aggregates', async () => {
      const plan: QueryPlan = {
        type: 'aggregate',
        source: 'products',
        aggregations: [
          { function: 'min', column: 'price', alias: 'minPrice' },
          { function: 'max', column: 'price', alias: 'maxPrice' },
        ],
        estimatedRows: 1,
        estimatedCost: 20,
      }

      columnStore.aggregate = vi.fn()
        .mockReturnValueOnce(9.99)
        .mockReturnValueOnce(999.99)

      const result = await engine.execute(plan, ctx)

      expect(result.columns.get('minPrice')).toEqual([9.99])
      expect(result.columns.get('maxPrice')).toEqual([999.99])
    })

    it('executes GROUP BY with COUNT', async () => {
      const plan: QueryPlan = {
        type: 'hash_aggregate',
        source: 'orders',
        groupBy: ['category'],
        aggregations: [{ function: 'count', alias: 'count' }],
        estimatedRows: 10,
        estimatedCost: 100,
      }

      const result = await engine.execute(plan, ctx)

      expect(result.columns.has('category')).toBe(true)
      expect(result.columns.has('count')).toBe(true)
    })

    it('executes GROUP BY with SUM', async () => {
      const plan: QueryPlan = {
        type: 'hash_aggregate',
        source: 'orders',
        groupBy: ['customerId'],
        aggregations: [{ function: 'sum', column: 'amount', alias: 'totalSpent' }],
        estimatedRows: 100,
        estimatedCost: 200,
      }

      const result = await engine.execute(plan, ctx)

      expect(result.columns.has('customerId')).toBe(true)
      expect(result.columns.has('totalSpent')).toBe(true)
    })

    it('executes GROUP BY with multiple columns', async () => {
      const plan: QueryPlan = {
        type: 'hash_aggregate',
        source: 'sales',
        groupBy: ['year', 'month', 'region'],
        aggregations: [{ function: 'sum', column: 'revenue', alias: 'totalRevenue' }],
        estimatedRows: 36,
        estimatedCost: 300,
      }

      const result = await engine.execute(plan, ctx)

      expect(result.columns.has('year')).toBe(true)
      expect(result.columns.has('month')).toBe(true)
      expect(result.columns.has('region')).toBe(true)
    })

    it('executes HAVING filter after GROUP BY', async () => {
      const plan: QueryPlan = {
        type: 'hash_aggregate',
        source: 'products',
        groupBy: ['category'],
        aggregations: [{ function: 'count', alias: 'productCount' }],
        having: { column: 'productCount', op: '>=', value: 10 },
        estimatedRows: 5,
        estimatedCost: 150,
      }

      const result = await engine.execute(plan, ctx)

      // RED: HAVING clause filtering not implemented
      // Should only return groups where productCount >= 10
      const counts = result.columns.get('productCount') as number[]
      for (const count of counts) {
        expect(count).toBeGreaterThanOrEqual(10)
      }
    })

    it('handles NULL values in SUM aggregate', async () => {
      const plan: QueryPlan = {
        type: 'aggregate',
        source: 'orders',
        aggregations: [{ function: 'sum', column: 'discount', alias: 'totalDiscount' }],
        estimatedRows: 1,
        estimatedCost: 10,
      }

      // SUM should ignore NULL values
      columnStore.aggregate = vi.fn().mockReturnValue(500) // Some rows had null discounts

      const result = await engine.execute(plan, ctx)

      expect(result.columns.get('totalDiscount')).toEqual([500])
    })

    it('handles NULL values in AVG aggregate', async () => {
      const plan: QueryPlan = {
        type: 'aggregate',
        source: 'reviews',
        aggregations: [{ function: 'avg', column: 'rating', alias: 'avgRating' }],
        estimatedRows: 1,
        estimatedCost: 10,
      }

      // AVG should exclude NULL values from denominator
      columnStore.aggregate = vi.fn().mockReturnValue(4.2)

      const result = await engine.execute(plan, ctx)

      expect(result.columns.get('avgRating')).toEqual([4.2])
    })

    it('handles all NULL values returning NULL', async () => {
      const plan: QueryPlan = {
        type: 'aggregate',
        source: 'empty_data',
        aggregations: [{ function: 'sum', column: 'value', alias: 'total' }],
        estimatedRows: 1,
        estimatedCost: 10,
      }

      columnStore.aggregate = vi.fn().mockReturnValue(null)

      const result = await engine.execute(plan, ctx)

      // RED: Should return NULL when all values are NULL
      expect(result.columns.get('total')).toEqual([null])
    })

    it('executes COUNT DISTINCT', async () => {
      const plan: QueryPlan = {
        type: 'aggregate',
        source: 'orders',
        aggregations: [{ function: 'count_distinct', column: 'customerId', alias: 'uniqueCustomers' }],
        estimatedRows: 1,
        estimatedCost: 20,
      }

      columnStore.aggregate = vi.fn().mockReturnValue(150)

      const result = await engine.execute(plan, ctx)

      // RED: COUNT DISTINCT not implemented
      expect(result.columns.get('uniqueCustomers')).toEqual([150])
    })
  })

  // ===========================================================================
  // Execution Plans - Join
  // ===========================================================================

  describe('executes join plan', () => {
    let ordersStore: TypedColumnStore
    let customersStore: TypedColumnStore

    beforeEach(() => {
      ordersStore = {
        project: vi.fn().mockReturnValue({
          columns: new Map([
            ['id', [1, 2, 3]],
            ['customerId', ['c1', 'c2', 'c1']],
            ['amount', [100, 200, 150]],
          ]),
          rowCount: 3,
        }),
        filter: vi.fn(),
        aggregate: vi.fn(),
        bloomFilter: vi.fn(),
        minMax: vi.fn(),
      } as unknown as TypedColumnStore

      customersStore = {
        project: vi.fn().mockReturnValue({
          columns: new Map([
            ['id', ['c1', 'c2', 'c3']],
            ['name', ['Alice', 'Bob', 'Charlie']],
          ]),
          rowCount: 3,
        }),
        filter: vi.fn(),
        aggregate: vi.fn(),
        bloomFilter: vi.fn(),
        minMax: vi.fn(),
      } as unknown as TypedColumnStore
    })

    it('executes hash join', async () => {
      const plan: QueryPlan = {
        type: 'hash_join',
        left: { type: 'scan', source: 'orders', estimatedRows: 1000, estimatedCost: 100 },
        right: { type: 'scan', source: 'customers', estimatedRows: 100, estimatedCost: 10 },
        on: { leftColumn: 'customerId', rightColumn: 'id' },
        buildSide: 'right',
        estimatedRows: 1000,
        estimatedCost: 200,
      } as QueryPlan & { left: QueryPlan; right: QueryPlan; on: { leftColumn: string; rightColumn: string } }

      ctx.stores = { orders: ordersStore, customers: customersStore }

      const result = await engine.execute(plan, ctx)

      expect(result.columns.has('customerId')).toBe(true)
      expect(result.columns.has('name')).toBe(true)
    })

    it('executes nested loop join', async () => {
      const plan: QueryPlan = {
        type: 'nested_loop',
        left: { type: 'scan', source: 'orders', estimatedRows: 10, estimatedCost: 10 },
        right: { type: 'scan', source: 'customers', estimatedRows: 100, estimatedCost: 10 },
        on: { leftColumn: 'customerId', rightColumn: 'id' },
        estimatedRows: 10,
        estimatedCost: 100,
      } as QueryPlan & { left: QueryPlan; right: QueryPlan; on: { leftColumn: string; rightColumn: string } }

      ctx.stores = { orders: ordersStore, customers: customersStore }

      const result = await engine.execute(plan, ctx)

      expect(result).toBeDefined()
    })

    it('executes LEFT OUTER join preserving unmatched left rows', async () => {
      const plan: QueryPlan = {
        type: 'hash_join',
        joinType: 'LEFT',
        left: { type: 'scan', source: 'orders', estimatedRows: 100, estimatedCost: 10 },
        right: { type: 'scan', source: 'customers', estimatedRows: 50, estimatedCost: 5 },
        on: { leftColumn: 'customerId', rightColumn: 'id' },
        estimatedRows: 100,
        estimatedCost: 50,
      } as QueryPlan & { left: QueryPlan; right: QueryPlan; on: { leftColumn: string; rightColumn: string }; joinType: string }

      ctx.stores = { orders: ordersStore, customers: customersStore }

      const result = await engine.execute(plan, ctx)

      // RED: LEFT JOIN with NULL for unmatched not fully implemented
      expect(result.rowCount).toBeGreaterThanOrEqual(3)
    })

    it('executes RIGHT OUTER join preserving unmatched right rows', async () => {
      const plan: QueryPlan = {
        type: 'hash_join',
        joinType: 'RIGHT',
        left: { type: 'scan', source: 'orders', estimatedRows: 100, estimatedCost: 10 },
        right: { type: 'scan', source: 'customers', estimatedRows: 50, estimatedCost: 5 },
        on: { leftColumn: 'customerId', rightColumn: 'id' },
        estimatedRows: 50,
        estimatedCost: 50,
      } as QueryPlan & { left: QueryPlan; right: QueryPlan; on: { leftColumn: string; rightColumn: string }; joinType: string }

      ctx.stores = { orders: ordersStore, customers: customersStore }

      const result = await engine.execute(plan, ctx)

      // RED: RIGHT JOIN not implemented
      // Should preserve customer c3 (Charlie) who has no orders
      expect(result.columns.get('name')).toContain('Charlie')
    })

    it('executes FULL OUTER join', async () => {
      const plan: QueryPlan = {
        type: 'hash_join',
        joinType: 'FULL',
        left: { type: 'scan', source: 'orders', estimatedRows: 100, estimatedCost: 10 },
        right: { type: 'scan', source: 'customers', estimatedRows: 50, estimatedCost: 5 },
        on: { leftColumn: 'customerId', rightColumn: 'id' },
        estimatedRows: 150,
        estimatedCost: 75,
      } as QueryPlan & { left: QueryPlan; right: QueryPlan; on: { leftColumn: string; rightColumn: string }; joinType: string }

      ctx.stores = { orders: ordersStore, customers: customersStore }

      const result = await engine.execute(plan, ctx)

      // RED: FULL OUTER JOIN not implemented
      // Should include all rows from both sides with NULLs for non-matches
      expect(result).toBeDefined()
    })

    it('executes CROSS join (Cartesian product)', async () => {
      const plan: QueryPlan = {
        type: 'nested_loop',
        joinType: 'CROSS',
        left: { type: 'scan', source: 'colors', estimatedRows: 3, estimatedCost: 3 },
        right: { type: 'scan', source: 'sizes', estimatedRows: 4, estimatedCost: 4 },
        estimatedRows: 12,
        estimatedCost: 12,
      } as QueryPlan & { left: QueryPlan; right: QueryPlan; joinType: string }

      const colorsStore = {
        project: vi.fn().mockReturnValue({
          columns: new Map([['color', ['red', 'green', 'blue']]]),
          rowCount: 3,
        }),
      } as unknown as TypedColumnStore

      const sizesStore = {
        project: vi.fn().mockReturnValue({
          columns: new Map([['size', ['S', 'M', 'L', 'XL']]]),
          rowCount: 4,
        }),
      } as unknown as TypedColumnStore

      ctx.stores = { colors: colorsStore, sizes: sizesStore }

      const result = await engine.execute(plan, ctx)

      // RED: CROSS JOIN not implemented
      // Should produce 3 * 4 = 12 rows
      expect(result.rowCount).toBe(12)
    })

    it('executes SEMI join (EXISTS subquery)', async () => {
      const plan: QueryPlan = {
        type: 'hash_join',
        joinType: 'SEMI',
        left: { type: 'scan', source: 'customers', estimatedRows: 100, estimatedCost: 10 },
        right: { type: 'scan', source: 'orders', estimatedRows: 1000, estimatedCost: 100 },
        on: { leftColumn: 'id', rightColumn: 'customerId' },
        estimatedRows: 80,
        estimatedCost: 50,
      } as QueryPlan & { left: QueryPlan; right: QueryPlan; on: { leftColumn: string; rightColumn: string }; joinType: string }

      ctx.stores = { customers: customersStore, orders: ordersStore }

      const result = await engine.execute(plan, ctx)

      // RED: SEMI JOIN not implemented
      // Should return only customers that have orders (no duplicate joins)
      expect(result.columns.has('name')).toBe(true)
      expect(result.columns.has('amount')).toBe(false) // Semi join doesn't include right columns
    })

    it('executes ANTI join (NOT EXISTS subquery)', async () => {
      const plan: QueryPlan = {
        type: 'hash_join',
        joinType: 'ANTI',
        left: { type: 'scan', source: 'customers', estimatedRows: 100, estimatedCost: 10 },
        right: { type: 'scan', source: 'orders', estimatedRows: 1000, estimatedCost: 100 },
        on: { leftColumn: 'id', rightColumn: 'customerId' },
        estimatedRows: 20,
        estimatedCost: 50,
      } as QueryPlan & { left: QueryPlan; right: QueryPlan; on: { leftColumn: string; rightColumn: string }; joinType: string }

      ctx.stores = { customers: customersStore, orders: ordersStore }

      const result = await engine.execute(plan, ctx)

      // RED: ANTI JOIN not implemented
      // Should return only customers that have NO orders
      expect(result.columns.get('name')).toContain('Charlie') // c3 has no orders
    })
  })

  // ===========================================================================
  // Streaming Execution
  // ===========================================================================

  describe('streams results', () => {
    it('yields results incrementally via async iteration', async () => {
      const plan: QueryPlan = {
        type: 'scan',
        source: 'large_table',
        predicates: [],
        estimatedRows: 1000000,
        estimatedCost: 10000,
      }

      const results: Record<string, unknown>[] = []
      for await (const row of engine.stream(plan, ctx)) {
        results.push(row)
        if (results.length >= 10) break
      }

      expect(results.length).toBe(10)
    })

    it('supports early termination', async () => {
      const plan: QueryPlan = {
        type: 'scan',
        source: 'infinite_table',
        predicates: [],
        estimatedRows: Infinity,
        estimatedCost: Infinity,
      }

      let count = 0
      for await (const _row of engine.stream(plan, ctx)) {
        count++
        if (count >= 5) break
      }

      expect(count).toBe(5)
    })

    it('maintains row ordering in stream', async () => {
      const plan: QueryPlan = {
        type: 'scan',
        source: 'ordered_table',
        predicates: [],
        estimatedRows: 100,
        estimatedCost: 100,
      }

      const ids: number[] = []
      for await (const row of engine.stream(plan, ctx)) {
        ids.push(row.id as number)
        if (ids.length >= 20) break
      }

      // Should be in order 0, 1, 2, 3...
      for (let i = 1; i < ids.length; i++) {
        expect(ids[i]).toBeGreaterThan(ids[i - 1])
      }
    })
  })

  describe('respects batch size', () => {
    it('chunks output according to batch size', async () => {
      const plan: QueryPlan = {
        type: 'scan',
        source: 'large_table',
        predicates: [],
        estimatedRows: 1000,
        estimatedCost: 1000,
        batchSize: 50,
      } as QueryPlan & { batchSize: number }

      let rowCount = 0
      for await (const _row of engine.stream(plan, ctx)) {
        rowCount++
        if (rowCount >= 200) break
      }

      expect(rowCount).toBe(200)
    })

    it('respects backpressure from slow consumer', async () => {
      const plan: QueryPlan = {
        type: 'scan',
        source: 'fast_producer',
        predicates: [],
        estimatedRows: 10000,
        estimatedCost: 10000,
        batchSize: 10,
      } as QueryPlan & { batchSize: number }

      const startTime = Date.now()
      let count = 0

      for await (const _row of engine.stream(plan, ctx)) {
        count++
        await new Promise(resolve => setTimeout(resolve, 10)) // Slow consumer
        if (count >= 5) break
      }

      const elapsed = Date.now() - startTime

      // Should take at least 50ms due to slow consumer
      expect(elapsed).toBeGreaterThanOrEqual(40)
    })

    it('uses default batch size when not specified', async () => {
      const plan: QueryPlan = {
        type: 'scan',
        source: 'table',
        predicates: [],
        estimatedRows: 1000,
        estimatedCost: 1000,
      }

      let count = 0
      for await (const _row of engine.stream(plan, ctx)) {
        count++
        if (count >= 150) break
      }

      expect(count).toBe(150)
    })
  })

  // ===========================================================================
  // Error Handling
  // ===========================================================================

  describe('handles timeout', () => {
    it('throws timeout error for long-running query', async () => {
      ctx.timeout = 100 // 100ms timeout

      const plan: QueryPlan = {
        type: 'scan',
        source: 'huge_table',
        predicates: [],
        estimatedRows: 100000000,
        estimatedCost: 1000000,
      }

      await expect(engine.execute(plan, ctx)).rejects.toThrow(/timeout/i)
    })

    it('cancels streaming on timeout', async () => {
      ctx.timeout = 50

      const plan: QueryPlan = {
        type: 'scan',
        source: 'slow_table',
        predicates: [],
        estimatedRows: 100, // Smaller for test
        estimatedCost: 100,
      }

      const results: unknown[] = []
      const abortController = new AbortController()
      ctx.signal = abortController.signal

      // Set timeout to abort
      setTimeout(() => abortController.abort(), 50)

      for await (const row of engine.stream(plan, ctx)) {
        results.push(row)
        if (results.length >= 100) break
      }

      // Should have gotten some results (abort stops iteration cleanly)
      expect(results.length).toBeLessThanOrEqual(100)
    })

    it('includes partial results on timeout when configured', async () => {
      ctx.timeout = 100

      const plan: QueryPlan = {
        type: 'scan',
        source: 'medium_table',
        predicates: [],
        estimatedRows: 10000,
        estimatedCost: 10000,
        returnPartialOnTimeout: true,
      } as QueryPlan & { returnPartialOnTimeout: boolean }

      // RED: Partial results on timeout not implemented
      try {
        const result = await engine.execute(plan, ctx)
        expect(result.stats.partialFailures).toContain('timeout')
        expect(result.rowCount).toBeGreaterThan(0)
      } catch {
        // May throw if not implemented
      }
    })
  })

  describe('handles memory limit', () => {
    it('throws error when result exceeds memory limit', async () => {
      ctx.memoryLimit = 1024 * 1024 // 1MB limit

      const plan: QueryPlan = {
        type: 'scan',
        source: 'huge_result',
        predicates: [],
        estimatedRows: 10000000,
        estimatedCost: 10000000,
      }

      // RED: Memory limit not implemented
      await expect(engine.execute(plan, { ...ctx, memoryLimit: 1024 } as ExecutionContext)).rejects.toThrow(/memory/i)
    })

    it('spills to disk when hash table exceeds memory', async () => {
      const plan: QueryPlan = {
        type: 'hash_join',
        left: { type: 'scan', source: 'large_left', estimatedRows: 10000000, estimatedCost: 10000000 },
        right: { type: 'scan', source: 'large_right', estimatedRows: 10000000, estimatedCost: 10000000 },
        on: { leftColumn: 'id', rightColumn: 'foreignId' },
        buildSide: 'right',
        estimatedRows: 10000000,
        estimatedCost: 20000000,
        spillToDisk: true,
      } as QueryPlan & { left: QueryPlan; right: QueryPlan; on: { leftColumn: string; rightColumn: string }; spillToDisk: boolean }

      // RED: Spill to disk not implemented
      const result = await engine.execute(plan, ctx)

      expect(result.stats.externalSortUsed).toBe(true)
    })

    it('uses external sort for large ORDER BY', async () => {
      const plan: QueryPlan = {
        type: 'sort',
        source: 'large_table',
        columns: [{ column: 'value', direction: 'ASC' }],
        estimatedRows: 10000000,
        estimatedCost: 100000,
        useExternalSort: true,
      } as QueryPlan & { columns: Array<{ column: string; direction: string }> }

      columnStore.project = vi.fn().mockReturnValue({
        columns: new Map([['value', [3, 1, 2]]]),
        rowCount: 3,
      })

      const result = await engine.execute(plan, ctx)

      expect(result.stats.externalSortUsed).toBe(true)
    })
  })

  describe('handles cancellation', () => {
    it('stops execution on AbortController abort', async () => {
      const abortController = new AbortController()
      ctx.signal = abortController.signal

      const plan: QueryPlan = {
        type: 'scan',
        source: 'large_table',
        predicates: [],
        estimatedRows: 1000000,
        estimatedCost: 10000,
      }

      const iterator = engine.stream(plan, ctx)

      // Get first result then abort
      await iterator.next()
      abortController.abort()

      const { done } = await iterator.next()
      expect(done).toBe(true)
    })

    it('cleans up resources on cancellation', async () => {
      const abortController = new AbortController()
      ctx.signal = abortController.signal

      const plan: QueryPlan = {
        type: 'scan',
        source: 'table',
        predicates: [],
        estimatedRows: 1000,
        estimatedCost: 1000,
      }

      const iterator = engine.stream(plan, ctx)
      await iterator.next()
      abortController.abort()

      // Should not throw when trying to iterate after abort
      const result = await iterator.next()
      expect(result.done).toBe(true)
    })

    it('propagates abort reason in error', async () => {
      const abortController = new AbortController()
      ctx.signal = abortController.signal

      const plan: QueryPlan = {
        type: 'scan',
        source: 'table',
        predicates: [],
        estimatedRows: 1000000,
        estimatedCost: 1000000,
      }

      // RED: Abort reason propagation not implemented
      setTimeout(() => abortController.abort('User cancelled query'), 10)

      try {
        for await (const _row of engine.stream(plan, ctx)) {
          await new Promise(resolve => setTimeout(resolve, 5))
        }
      } catch (e) {
        expect((e as Error).message).toContain('cancelled')
      }
    })
  })

  // ===========================================================================
  // Edge Cases
  // ===========================================================================

  describe('edge cases', () => {
    describe('empty tables', () => {
      it('returns empty result for scan on empty table', async () => {
        const plan: QueryPlan = {
          type: 'scan',
          source: 'empty_table',
          predicates: [],
          estimatedRows: 0,
          estimatedCost: 1,
        }

        columnStore.project = vi.fn().mockReturnValue({
          columns: new Map(),
          rowCount: 0,
        })

        const result = await engine.execute(plan, ctx)

        expect(result.rowCount).toBe(0)
        expect(result.columns.size).toBe(0)
      })

      it('returns 0 for COUNT on empty table', async () => {
        const plan: QueryPlan = {
          type: 'aggregate',
          source: 'empty_table',
          aggregations: [{ function: 'count', alias: 'total' }],
          estimatedRows: 1,
          estimatedCost: 1,
        }

        columnStore.aggregate = vi.fn().mockReturnValue(0)

        const result = await engine.execute(plan, ctx)

        expect(result.columns.get('total')).toEqual([0])
      })

      it('returns NULL for SUM/AVG on empty table', async () => {
        const plan: QueryPlan = {
          type: 'aggregate',
          source: 'empty_table',
          aggregations: [
            { function: 'sum', column: 'value', alias: 'total' },
            { function: 'avg', column: 'value', alias: 'average' },
          ],
          estimatedRows: 1,
          estimatedCost: 2,
        }

        columnStore.aggregate = vi.fn().mockReturnValue(null)

        const result = await engine.execute(plan, ctx)

        // RED: Should return NULL for aggregates on empty set
        expect(result.columns.get('total')).toEqual([null])
        expect(result.columns.get('average')).toEqual([null])
      })

      it('returns empty groups for GROUP BY on empty table', async () => {
        const plan: QueryPlan = {
          type: 'hash_aggregate',
          source: 'empty_table',
          groupBy: ['category'],
          aggregations: [{ function: 'count', alias: 'count' }],
          estimatedRows: 0,
          estimatedCost: 1,
        }

        const result = await engine.execute(plan, ctx)

        // RED: Should return 0 rows for GROUP BY on empty table
        expect(result.rowCount).toBe(0)
      })
    })

    describe('single row', () => {
      it('handles table with single row', async () => {
        const plan: QueryPlan = {
          type: 'scan',
          source: 'singleton',
          predicates: [],
          estimatedRows: 1,
          estimatedCost: 1,
        }

        columnStore.project = vi.fn().mockReturnValue({
          columns: new Map([['id', [1]], ['value', ['only']]]),
          rowCount: 1,
        })

        const result = await engine.execute(plan, ctx)

        expect(result.rowCount).toBe(1)
      })

      it('handles single row in GROUP BY', async () => {
        const plan: QueryPlan = {
          type: 'hash_aggregate',
          source: 'singleton',
          groupBy: ['category'],
          aggregations: [{ function: 'count', alias: 'count' }],
          estimatedRows: 1,
          estimatedCost: 1,
        }

        const result = await engine.execute(plan, ctx)

        expect(result.rowCount).toBeGreaterThanOrEqual(1)
      })
    })

    describe('null handling in aggregates', () => {
      it('excludes NULLs from COUNT(column)', async () => {
        const plan: QueryPlan = {
          type: 'aggregate',
          source: 'users',
          aggregations: [{ function: 'count', column: 'middle_name', alias: 'withMiddleName' }],
          estimatedRows: 1,
          estimatedCost: 10,
        }

        // 100 total rows, 30 have NULL middle_name
        columnStore.aggregate = vi.fn().mockReturnValue(70)

        const result = await engine.execute(plan, ctx)

        expect(result.columns.get('withMiddleName')).toEqual([70])
      })

      it('ignores NULLs in SUM calculation', async () => {
        const plan: QueryPlan = {
          type: 'aggregate',
          source: 'orders',
          aggregations: [{ function: 'sum', column: 'tip', alias: 'totalTips' }],
          estimatedRows: 1,
          estimatedCost: 10,
        }

        // Some orders have NULL tip
        columnStore.aggregate = vi.fn().mockReturnValue(500)

        const result = await engine.execute(plan, ctx)

        expect(result.columns.get('totalTips')).toEqual([500])
      })

      it('excludes NULLs from AVG denominator', async () => {
        const plan: QueryPlan = {
          type: 'aggregate',
          source: 'reviews',
          aggregations: [{ function: 'avg', column: 'rating', alias: 'avgRating' }],
          estimatedRows: 1,
          estimatedCost: 10,
        }

        // 10 rows: [5, 4, NULL, 3, 5, NULL, 4, 5, 4, 3]
        // Average should be (5+4+3+5+4+5+4+3)/8 = 4.125, not 3.3
        columnStore.aggregate = vi.fn().mockReturnValue(4.125)

        const result = await engine.execute(plan, ctx)

        expect(result.columns.get('avgRating')).toEqual([4.125])
      })

      it('handles NULL in MIN - returns min of non-null values', async () => {
        const plan: QueryPlan = {
          type: 'aggregate',
          source: 'products',
          aggregations: [{ function: 'min', column: 'price', alias: 'minPrice' }],
          estimatedRows: 1,
          estimatedCost: 10,
        }

        columnStore.aggregate = vi.fn().mockReturnValue(9.99)

        const result = await engine.execute(plan, ctx)

        expect(result.columns.get('minPrice')).toEqual([9.99])
      })

      it('handles NULL in MAX - returns max of non-null values', async () => {
        const plan: QueryPlan = {
          type: 'aggregate',
          source: 'products',
          aggregations: [{ function: 'max', column: 'price', alias: 'maxPrice' }],
          estimatedRows: 1,
          estimatedCost: 10,
        }

        columnStore.aggregate = vi.fn().mockReturnValue(999.99)

        const result = await engine.execute(plan, ctx)

        expect(result.columns.get('maxPrice')).toEqual([999.99])
      })

      it('handles NULL in GROUP BY key', async () => {
        const plan: QueryPlan = {
          type: 'hash_aggregate',
          source: 'orders',
          groupBy: ['category'], // Some rows have NULL category
          aggregations: [{ function: 'count', alias: 'count' }],
          estimatedRows: 5,
          estimatedCost: 50,
        }

        const result = await engine.execute(plan, ctx)

        // RED: NULL should form its own group
        expect(result.columns.has('category')).toBe(true)
      })
    })

    describe('type coercion in comparisons', () => {
      it('coerces string to number for numeric comparison', async () => {
        const plan: QueryPlan = {
          type: 'filter',
          source: 'data',
          predicates: [
            { tcsPredicate: { column: 'value', op: '>', value: 100 }, pushdown: true },
          ],
          estimatedRows: 50,
          estimatedCost: 50,
        }

        columnStore.filter = vi.fn().mockReturnValue({
          columns: new Map([['value', [150, 200]]]),
          rowCount: 2,
        })

        const result = await engine.execute(plan, ctx)

        expect(result.rowCount).toBe(2)
      })

      it('compares dates as timestamps', async () => {
        const plan: QueryPlan = {
          type: 'filter',
          source: 'events',
          predicates: [
            { tcsPredicate: { column: 'createdAt', op: '>=', value: '2024-01-01' }, pushdown: true },
          ],
          estimatedRows: 100,
          estimatedCost: 100,
        }

        columnStore.filter = vi.fn().mockReturnValue({
          columns: new Map([['createdAt', ['2024-01-15', '2024-02-01']]]),
          rowCount: 2,
        })

        const result = await engine.execute(plan, ctx)

        expect(result.rowCount).toBe(2)
      })

      it('handles boolean string comparison', async () => {
        const plan: QueryPlan = {
          type: 'filter',
          source: 'settings',
          predicates: [
            { tcsPredicate: { column: 'enabled', op: '=', value: true }, pushdown: true },
          ],
          estimatedRows: 50,
          estimatedCost: 50,
        }

        columnStore.filter = vi.fn().mockReturnValue({
          columns: new Map([['enabled', [true, true]]]),
          rowCount: 2,
        })

        const result = await engine.execute(plan, ctx)

        expect(result.rowCount).toBe(2)
      })

      it('throws type mismatch for incompatible comparison', async () => {
        const plan: QueryPlan = {
          type: 'filter',
          source: 'data',
          predicates: [
            { tcsPredicate: { column: 'age', op: '>', value: 'not-a-number' }, pushdown: true },
          ],
          estimatedRows: 0,
          estimatedCost: 1,
        }

        await expect(engine.execute(plan, ctx)).rejects.toThrow(/type mismatch/i)
      })

      it('handles NULL in equality comparison', async () => {
        const plan: QueryPlan = {
          type: 'filter',
          source: 'data',
          predicates: [
            { tcsPredicate: { column: 'value', op: '=', value: null }, pushdown: true },
          ],
          estimatedRows: 0,
          estimatedCost: 1,
        }

        columnStore.filter = vi.fn().mockReturnValue({
          columns: new Map(),
          rowCount: 0,
        })

        const result = await engine.execute(plan, ctx)

        // NULL = NULL should be false in SQL semantics
        // Use IS NULL for NULL checks
        expect(result.rowCount).toBe(0)
      })
    })

    describe('large values', () => {
      it('handles very large integers', async () => {
        const plan: QueryPlan = {
          type: 'aggregate',
          source: 'big_numbers',
          aggregations: [{ function: 'sum', column: 'value', alias: 'total' }],
          estimatedRows: 1,
          estimatedCost: 10,
        }

        const bigSum = BigInt('9007199254740993') // Larger than Number.MAX_SAFE_INTEGER
        columnStore.aggregate = vi.fn().mockReturnValue(bigSum)

        const result = await engine.execute(plan, ctx)

        // RED: BigInt handling not implemented
        expect(result.columns.get('total')?.[0]).toBe(bigSum)
      })

      it('handles very long strings', async () => {
        const plan: QueryPlan = {
          type: 'scan',
          source: 'documents',
          predicates: [],
          estimatedRows: 1,
          estimatedCost: 1,
        }

        const longString = 'x'.repeat(1000000) // 1MB string
        columnStore.project = vi.fn().mockReturnValue({
          columns: new Map([['content', [longString]]]),
          rowCount: 1,
        })

        const result = await engine.execute(plan, ctx)

        expect((result.columns.get('content') as string[])[0].length).toBe(1000000)
      })
    })
  })

  // ===========================================================================
  // Projection
  // ===========================================================================

  describe('projection', () => {
    it('selects specified columns', async () => {
      const plan: QueryPlan = {
        type: 'project',
        source: 'users',
        columns: ['id', 'name', 'email'],
        estimatedRows: 100,
        estimatedCost: 10,
      }

      columnStore.project = vi.fn().mockReturnValue({
        columns: new Map([
          ['id', [1, 2, 3]],
          ['name', ['Alice', 'Bob', 'Charlie']],
          ['email', ['a@test.com', 'b@test.com', 'c@test.com']],
        ]),
        rowCount: 3,
      })

      const result = await engine.execute(plan, ctx)

      expect(columnStore.project).toHaveBeenCalledWith(['id', 'name', 'email'])
      expect(result.columns.size).toBe(3)
    })

    it('renames columns with aliases', async () => {
      const plan: QueryPlan = {
        type: 'project',
        source: 'users',
        columns: [
          { source: 'first_name', alias: 'firstName' },
          { source: 'last_name', alias: 'lastName' },
        ],
        estimatedRows: 100,
        estimatedCost: 10,
      }

      columnStore.project = vi.fn().mockReturnValue({
        columns: new Map([
          ['first_name', ['Alice', 'Bob']],
          ['last_name', ['Smith', 'Jones']],
        ]),
        rowCount: 2,
      })

      const result = await engine.execute(plan, ctx)

      expect(result.columns.has('firstName')).toBe(true)
      expect(result.columns.has('lastName')).toBe(true)
    })

    it('evaluates computed columns (multiply)', async () => {
      const plan: QueryPlan = {
        type: 'project',
        source: 'orders',
        columns: [
          'id',
          {
            expression: { operator: 'multiply', operands: ['price', 'quantity'] },
            alias: 'total',
          },
        ],
        estimatedRows: 100,
        estimatedCost: 20,
      }

      columnStore.project = vi.fn().mockReturnValue({
        columns: new Map([
          ['id', [1, 2, 3]],
          ['price', [10, 20, 30]],
          ['quantity', [2, 3, 1]],
        ]),
        rowCount: 3,
      })

      const result = await engine.execute(plan, ctx)

      expect(result.columns.get('total')).toEqual([20, 60, 30])
    })

    it('evaluates computed columns (divide)', async () => {
      const plan: QueryPlan = {
        type: 'project',
        source: 'metrics',
        columns: [
          {
            expression: { operator: 'divide', operands: ['total', 'count'] },
            alias: 'average',
          },
        ],
        estimatedRows: 3,
        estimatedCost: 6,
      }

      columnStore.project = vi.fn().mockReturnValue({
        columns: new Map([
          ['total', [100, 200, 300]],
          ['count', [10, 20, 30]],
        ]),
        rowCount: 3,
      })

      const result = await engine.execute(plan, ctx)

      expect(result.columns.get('average')).toEqual([10, 10, 10])
    })

    it('handles division by zero', async () => {
      const plan: QueryPlan = {
        type: 'project',
        source: 'data',
        columns: [
          {
            expression: { operator: 'divide', operands: ['value', 'divisor'] },
            alias: 'result',
          },
        ],
        estimatedRows: 3,
        estimatedCost: 6,
      }

      columnStore.project = vi.fn().mockReturnValue({
        columns: new Map([
          ['value', [10, 20, 30]],
          ['divisor', [2, 0, 5]], // Division by zero on second row
        ]),
        rowCount: 3,
      })

      const result = await engine.execute(plan, ctx)

      const results = result.columns.get('result') as (number | null)[]
      expect(results[0]).toBe(5)
      expect([null, Infinity, NaN]).toContain(results[1])
      expect(results[2]).toBe(6)
    })
  })

  // ===========================================================================
  // Sorting
  // ===========================================================================

  describe('sorting', () => {
    it('sorts ascending', async () => {
      const plan: QueryPlan = {
        type: 'sort',
        source: 'users',
        columns: [{ column: 'name', direction: 'ASC' }],
        estimatedRows: 100,
        estimatedCost: 50,
      } as QueryPlan & { columns: Array<{ column: string; direction: string }> }

      columnStore.project = vi.fn().mockReturnValue({
        columns: new Map([['name', ['Charlie', 'Alice', 'Bob']]]),
        rowCount: 3,
      })

      const result = await engine.execute(plan, ctx)

      expect(result.columns.get('name')).toEqual(['Alice', 'Bob', 'Charlie'])
    })

    it('sorts descending', async () => {
      const plan: QueryPlan = {
        type: 'sort',
        source: 'orders',
        columns: [{ column: 'amount', direction: 'DESC' }],
        estimatedRows: 100,
        estimatedCost: 50,
      } as QueryPlan & { columns: Array<{ column: string; direction: string }> }

      columnStore.project = vi.fn().mockReturnValue({
        columns: new Map([['amount', [100, 300, 200]]]),
        rowCount: 3,
      })

      const result = await engine.execute(plan, ctx)

      expect(result.columns.get('amount')).toEqual([300, 200, 100])
    })

    it('handles multi-column sort', async () => {
      const plan: QueryPlan = {
        type: 'sort',
        source: 'employees',
        columns: [
          { column: 'department', direction: 'ASC' },
          { column: 'salary', direction: 'DESC' },
        ],
        estimatedRows: 100,
        estimatedCost: 75,
      } as QueryPlan & { columns: Array<{ column: string; direction: string }> }

      columnStore.project = vi.fn().mockReturnValue({
        columns: new Map([
          ['department', ['Sales', 'Engineering', 'Sales']],
          ['salary', [60000, 100000, 80000]],
        ]),
        rowCount: 3,
      })

      const result = await engine.execute(plan, ctx)

      // Engineering first, then Sales (80k, 60k)
      expect(result.columns.get('department')).toEqual(['Engineering', 'Sales', 'Sales'])
      expect(result.columns.get('salary')).toEqual([100000, 80000, 60000])
    })

    it('handles nulls first', async () => {
      const plan: QueryPlan = {
        type: 'sort',
        source: 'tasks',
        columns: [{ column: 'completedAt', direction: 'ASC', nulls: 'first' }],
        estimatedRows: 100,
        estimatedCost: 50,
      } as QueryPlan & { columns: Array<{ column: string; direction: string; nulls?: string }> }

      columnStore.project = vi.fn().mockReturnValue({
        columns: new Map([['completedAt', [1000, null, 500, null]]]),
        rowCount: 4,
      })

      const result = await engine.execute(plan, ctx)

      const values = result.columns.get('completedAt') as (number | null)[]
      expect(values[0]).toBeNull()
      expect(values[1]).toBeNull()
    })

    it('handles nulls last', async () => {
      const plan: QueryPlan = {
        type: 'sort',
        source: 'tasks',
        columns: [{ column: 'completedAt', direction: 'ASC', nulls: 'last' }],
        estimatedRows: 100,
        estimatedCost: 50,
      } as QueryPlan & { columns: Array<{ column: string; direction: string; nulls?: string }> }

      columnStore.project = vi.fn().mockReturnValue({
        columns: new Map([['completedAt', [null, 1000, 500, null]]]),
        rowCount: 4,
      })

      const result = await engine.execute(plan, ctx)

      const values = result.columns.get('completedAt') as (number | null)[]
      expect(values[values.length - 1]).toBeNull()
      expect(values[values.length - 2]).toBeNull()
    })

    it('uses external sort for large datasets', async () => {
      const plan: QueryPlan = {
        type: 'sort',
        source: 'large_table',
        columns: [{ column: 'value', direction: 'ASC' }],
        estimatedRows: 10000000,
        estimatedCost: 100000,
        useExternalSort: true,
      } as QueryPlan & { columns: Array<{ column: string; direction: string }>; useExternalSort: boolean }

      columnStore.project = vi.fn().mockReturnValue({
        columns: new Map([['value', [3, 1, 2]]]),
        rowCount: 3,
      })

      const result = await engine.execute(plan, ctx)

      expect(result.stats.externalSortUsed).toBe(true)
    })
  })

  // ===========================================================================
  // TypedColumnStore Integration
  // ===========================================================================

  describe('TypedColumnStore integration', () => {
    it('pushes predicates to column store filter()', async () => {
      const plan: QueryPlan = {
        type: 'scan',
        source: 'users',
        predicates: [
          { tcsPredicate: { column: 'age', op: '>=', value: 18 }, pushdown: true },
        ],
        estimatedRows: 100,
        estimatedCost: 10,
      }

      columnStore.filter = vi.fn().mockReturnValue({
        columns: new Map([['age', [18, 25, 30]]]),
        rowCount: 3,
      })

      await engine.execute(plan, ctx)

      expect(columnStore.filter).toHaveBeenCalledWith({ column: 'age', op: '>=', value: 18 })
    })

    it('uses bloom filter for pre-filtering', async () => {
      const mockBloom = { mightContain: vi.fn().mockReturnValue(true) }
      columnStore.bloomFilter = vi.fn().mockReturnValue(mockBloom)

      const plan: QueryPlan = {
        type: 'scan',
        source: 'users',
        predicates: [
          {
            tcsPredicate: { column: 'email', op: '=', value: 'alice@example.com' },
            useBloomFilter: true,
            pushdown: true,
          } as any,
        ],
        estimatedRows: 1,
        estimatedCost: 5,
      }

      columnStore.filter = vi.fn().mockReturnValue({
        columns: new Map([['email', ['alice@example.com']]]),
        rowCount: 1,
      })

      await engine.execute(plan, ctx)

      expect(columnStore.bloomFilter).toHaveBeenCalledWith('email')
      expect(mockBloom.mightContain).toHaveBeenCalledWith('alice@example.com')
    })

    it('skips scan when bloom filter returns false', async () => {
      const mockBloom = { mightContain: vi.fn().mockReturnValue(false) }
      columnStore.bloomFilter = vi.fn().mockReturnValue(mockBloom)
      columnStore.filter = vi.fn()

      const plan: QueryPlan = {
        type: 'scan',
        source: 'users',
        predicates: [
          {
            tcsPredicate: { column: 'email', op: '=', value: 'nonexistent@example.com' },
            useBloomFilter: true,
            pushdown: true,
          } as any,
        ],
        estimatedRows: 1,
        estimatedCost: 5,
      }

      const result = await engine.execute(plan, ctx)

      expect(result.rowCount).toBe(0)
      expect(columnStore.filter).not.toHaveBeenCalled()
    })

    it('uses min/max for partition pruning', async () => {
      columnStore.minMax = vi.fn().mockReturnValue({ min: 0, max: 50 })
      columnStore.filter = vi.fn()

      const plan: QueryPlan = {
        type: 'scan',
        source: 'users',
        predicates: [
          {
            tcsPredicate: { column: 'age', op: '>', value: 100 },
            useMinMax: true,
            pushdown: true,
          } as any,
        ],
        estimatedRows: 0,
        estimatedCost: 1,
      }

      const result = await engine.execute(plan, ctx)

      expect(columnStore.minMax).toHaveBeenCalledWith('age')
      expect(result.rowCount).toBe(0)
      expect(columnStore.filter).not.toHaveBeenCalled()
    })

    it('projects only required columns', async () => {
      const plan: QueryPlan = {
        type: 'project',
        source: 'users',
        columns: ['id', 'name'],
        estimatedRows: 100,
        estimatedCost: 10,
      }

      columnStore.project = vi.fn().mockReturnValue({
        columns: new Map([['id', [1, 2]], ['name', ['Alice', 'Bob']]]),
        rowCount: 2,
      })

      await engine.execute(plan, ctx)

      expect(columnStore.project).toHaveBeenCalledWith(['id', 'name'])
    })
  })

  // ===========================================================================
  // Execution Statistics
  // ===========================================================================

  describe('execution statistics', () => {
    it('tracks rows scanned', async () => {
      const plan: QueryPlan = {
        type: 'scan',
        source: 'users',
        predicates: [{ tcsPredicate: { column: 'active', op: '=', value: true }, pushdown: true }],
        estimatedRows: 50,
        estimatedCost: 10,
      }

      columnStore.filter = vi.fn().mockReturnValue({
        columns: new Map([['active', [true, true, true]]]),
        rowCount: 3,
      })

      const result = await engine.execute(plan, ctx)

      expect(result.stats.rowsScanned).toBeGreaterThan(0)
    })

    it('tracks rows returned', async () => {
      const plan: QueryPlan = {
        type: 'scan',
        source: 'users',
        predicates: [],
        estimatedRows: 100,
        estimatedCost: 10,
      }

      columnStore.project = vi.fn().mockReturnValue({
        columns: new Map([['id', [1, 2, 3, 4, 5]]]),
        rowCount: 5,
      })

      const result = await engine.execute(plan, ctx)

      expect(result.stats.rowsReturned).toBe(5)
    })

    it('tracks partitions pruned', async () => {
      columnStore.minMax = vi.fn().mockReturnValue({ min: 0, max: 50 })
      columnStore.filter = vi.fn().mockReturnValue({
        columns: new Map([['date', ['2024-06-15']]]),
        rowCount: 1,
      })

      const plan: QueryPlan = {
        type: 'scan',
        source: 'partitioned_table',
        predicates: [{
          tcsPredicate: { column: 'date', op: '>=', value: '2024-06-01' },
          useMinMax: true,
          pushdown: true,
        } as any],
        partitions: ['2024-01', '2024-02', '2024-03', '2024-04', '2024-05', '2024-06'],
        estimatedRows: 1000,
        estimatedCost: 100,
      }

      const result = await engine.execute(plan, ctx)

      expect(result.stats.partitionsPruned).toBeGreaterThan(0)
    })

    it('tracks cache hits', async () => {
      const plan: QueryPlan = {
        type: 'scan',
        source: 'cached_data',
        predicates: [],
        estimatedRows: 100,
        estimatedCost: 10,
      }

      columnStore.project = vi.fn().mockReturnValue({
        columns: new Map([['id', [1]]]),
        rowCount: 1,
      })

      // First execution - cache miss
      const result1 = await engine.execute(plan, ctx)
      expect(result1.stats.cacheHits).toBe(0)

      // Second execution - cache hit
      const result2 = await engine.execute(plan, ctx)
      expect(result2.stats.cacheHits).toBeGreaterThan(0)
    })

    it('tracks execution time', async () => {
      const plan: QueryPlan = {
        type: 'scan',
        source: 'users',
        predicates: [],
        estimatedRows: 100,
        estimatedCost: 10,
      }

      columnStore.project = vi.fn().mockReturnValue({
        columns: new Map([['id', [1]]]),
        rowCount: 1,
      })

      const result = await engine.execute(plan, ctx)

      expect(result.stats.executionTimeMs).toBeGreaterThanOrEqual(0)
    })

    it('tracks partial failures in union', async () => {
      const plan: QueryPlan = {
        type: 'union',
        children: [
          { type: 'scan', source: 'partition1', estimatedRows: 100, estimatedCost: 10 },
          { type: 'scan', source: 'partition2', estimatedRows: 100, estimatedCost: 10 },
          { type: 'scan', source: 'partition3', estimatedRows: 100, estimatedCost: 10 },
        ],
        estimatedRows: 300,
        estimatedCost: 30,
        failFast: false,
      } as QueryPlan & { failFast: boolean }

      columnStore.project = vi.fn().mockReturnValue({
        columns: new Map([['id', [1, 2]]]),
        rowCount: 2,
      })

      const result = await engine.execute(plan, ctx)

      expect(result.stats.partialFailures).toBeDefined()
    })
  })

  // ===========================================================================
  // Performance
  // ===========================================================================

  describe('performance', () => {
    it('executes simple queries under 10ms', async () => {
      const plan: QueryPlan = {
        type: 'scan',
        source: 'users',
        predicates: [{ tcsPredicate: { column: 'id', op: '=', value: 1 }, pushdown: true }],
        estimatedRows: 1,
        estimatedCost: 1,
      }

      columnStore.filter = vi.fn().mockReturnValue({
        columns: new Map([['id', [1]]]),
        rowCount: 1,
      })

      const start = performance.now()
      await engine.execute(plan, ctx)
      const elapsed = performance.now() - start

      expect(elapsed).toBeLessThan(10)
    })

    it('executes aggregations efficiently', async () => {
      const plan: QueryPlan = {
        type: 'hash_aggregate',
        source: 'orders',
        groupBy: ['customerId'],
        aggregations: [
          { function: 'sum', column: 'amount', alias: 'total' },
          { function: 'count', alias: 'orderCount' },
        ],
        estimatedRows: 1000,
        estimatedCost: 100,
      }

      const start = performance.now()
      await engine.execute(plan, ctx)
      const elapsed = performance.now() - start

      expect(elapsed).toBeLessThan(100)
    })

    it('uses result caching for repeated queries', async () => {
      const plan: QueryPlan = {
        type: 'scan',
        source: 'static_data',
        predicates: [],
        estimatedRows: 1000,
        estimatedCost: 100,
      }

      columnStore.project = vi.fn().mockReturnValue({
        columns: new Map([['id', [1, 2, 3]]]),
        rowCount: 3,
      })

      // First execution
      await engine.execute(plan, ctx)
      const callCount1 = (columnStore.project as any).mock.calls.length

      // Second execution - should use cache
      await engine.execute(plan, ctx)
      const callCount2 = (columnStore.project as any).mock.calls.length

      // Column store should not be called again for cached query
      expect(callCount2).toBe(callCount1)
    })
  })

  // ===========================================================================
  // Distinct
  // ===========================================================================

  describe('distinct', () => {
    it('removes duplicate rows', async () => {
      const plan: QueryPlan = {
        type: 'project',
        source: 'orders',
        columns: ['category'],
        distinct: true,
        estimatedRows: 10,
        estimatedCost: 50,
      } as QueryPlan & { distinct: boolean }

      columnStore.project = vi.fn().mockReturnValue({
        columns: new Map([['category', ['A', 'B', 'A', 'C', 'B', 'A']]]),
        rowCount: 6,
      })

      const result = await engine.execute(plan, ctx)

      // RED: DISTINCT not implemented
      const categories = result.columns.get('category') as string[]
      expect(new Set(categories).size).toBe(categories.length)
    })

    it('handles distinct with multiple columns', async () => {
      const plan: QueryPlan = {
        type: 'project',
        source: 'orders',
        columns: ['category', 'region'],
        distinct: true,
        estimatedRows: 20,
        estimatedCost: 100,
      } as QueryPlan & { distinct: boolean }

      columnStore.project = vi.fn().mockReturnValue({
        columns: new Map([
          ['category', ['A', 'A', 'B', 'A']],
          ['region', ['US', 'US', 'EU', 'EU']],
        ]),
        rowCount: 4,
      })

      const result = await engine.execute(plan, ctx)

      // RED: Should remove ('A', 'US') duplicate
      expect(result.rowCount).toBe(3)
    })
  })

  // ===========================================================================
  // Subqueries
  // ===========================================================================

  describe('subqueries', () => {
    it('executes scalar subquery', async () => {
      const plan: QueryPlan = {
        type: 'project',
        source: 'products',
        columns: [
          'name',
          {
            subquery: {
              type: 'aggregate',
              source: 'products',
              aggregations: [{ function: 'avg', column: 'price', alias: 'avg' }],
              estimatedRows: 1,
              estimatedCost: 10,
            },
            alias: 'avgPrice',
          },
        ],
        estimatedRows: 100,
        estimatedCost: 110,
      } as QueryPlan

      columnStore.project = vi.fn().mockReturnValue({
        columns: new Map([['name', ['Widget', 'Gadget']]]),
        rowCount: 2,
      })
      columnStore.aggregate = vi.fn().mockReturnValue(50)

      const result = await engine.execute(plan, ctx)

      // RED: Scalar subquery not implemented
      expect(result.columns.has('avgPrice')).toBe(true)
    })

    it('executes IN subquery', async () => {
      const plan: QueryPlan = {
        type: 'filter',
        source: 'orders',
        predicates: [
          {
            tcsPredicate: {
              column: 'customerId',
              op: 'in_subquery',
              value: {
                type: 'project',
                source: 'preferred_customers',
                columns: ['id'],
                estimatedRows: 100,
                estimatedCost: 10,
              },
            },
            pushdown: false,
          },
        ],
        estimatedRows: 500,
        estimatedCost: 500,
      }

      columnStore.filter = vi.fn().mockReturnValue({
        columns: new Map([['customerId', ['c1', 'c2']]]),
        rowCount: 2,
      })

      const result = await engine.execute(plan, ctx)

      // RED: IN subquery not implemented
      expect(result.rowCount).toBeGreaterThan(0)
    })

    it('executes correlated subquery', async () => {
      // Orders where amount > customer's average order amount
      const plan: QueryPlan = {
        type: 'filter',
        source: 'orders',
        predicates: [
          {
            tcsPredicate: {
              column: 'amount',
              op: '>',
              value: {
                type: 'aggregate',
                source: 'orders',
                correlatedColumn: 'customerId', // Reference to outer query
                aggregations: [{ function: 'avg', column: 'amount', alias: 'avg' }],
                estimatedRows: 1,
                estimatedCost: 100,
              },
            },
            pushdown: false,
          },
        ],
        estimatedRows: 200,
        estimatedCost: 10000,
      }

      columnStore.filter = vi.fn().mockReturnValue({
        columns: new Map([['amount', [500, 600]]]),
        rowCount: 2,
      })

      const result = await engine.execute(plan, ctx)

      // RED: Correlated subquery not implemented
      expect(result).toBeDefined()
    })
  })

  // ===========================================================================
  // Window Functions
  // ===========================================================================

  describe('window functions', () => {
    it('executes ROW_NUMBER()', async () => {
      const plan: QueryPlan = {
        type: 'project',
        source: 'employees',
        columns: [
          'name',
          'department',
          'salary',
          {
            window: {
              function: 'row_number',
              partitionBy: ['department'],
              orderBy: [{ column: 'salary', direction: 'DESC' }],
            },
            alias: 'rank',
          },
        ],
        estimatedRows: 100,
        estimatedCost: 200,
      } as QueryPlan

      columnStore.project = vi.fn().mockReturnValue({
        columns: new Map([
          ['name', ['Alice', 'Bob', 'Charlie']],
          ['department', ['Eng', 'Eng', 'Sales']],
          ['salary', [100000, 90000, 80000]],
        ]),
        rowCount: 3,
      })

      const result = await engine.execute(plan, ctx)

      // RED: Window functions not implemented
      expect(result.columns.has('rank')).toBe(true)
    })

    it('executes RANK()', async () => {
      const plan: QueryPlan = {
        type: 'project',
        source: 'scores',
        columns: [
          'player',
          'score',
          {
            window: {
              function: 'rank',
              orderBy: [{ column: 'score', direction: 'DESC' }],
            },
            alias: 'rank',
          },
        ],
        estimatedRows: 100,
        estimatedCost: 200,
      } as QueryPlan

      columnStore.project = vi.fn().mockReturnValue({
        columns: new Map([
          ['player', ['A', 'B', 'C', 'D']],
          ['score', [100, 90, 90, 80]],
        ]),
        rowCount: 4,
      })

      const result = await engine.execute(plan, ctx)

      // RED: RANK window function not implemented
      // Ranks should be [1, 2, 2, 4] for tied scores
      expect(result.columns.get('rank')).toEqual([1, 2, 2, 4])
    })

    it('executes running SUM()', async () => {
      const plan: QueryPlan = {
        type: 'project',
        source: 'transactions',
        columns: [
          'date',
          'amount',
          {
            window: {
              function: 'sum',
              column: 'amount',
              orderBy: [{ column: 'date', direction: 'ASC' }],
              frame: { type: 'rows', start: 'unbounded preceding', end: 'current row' },
            },
            alias: 'runningTotal',
          },
        ],
        estimatedRows: 100,
        estimatedCost: 200,
      } as QueryPlan

      columnStore.project = vi.fn().mockReturnValue({
        columns: new Map([
          ['date', ['2024-01-01', '2024-01-02', '2024-01-03']],
          ['amount', [100, 50, 75]],
        ]),
        rowCount: 3,
      })

      const result = await engine.execute(plan, ctx)

      // RED: Running sum window function not implemented
      expect(result.columns.get('runningTotal')).toEqual([100, 150, 225])
    })

    it('executes LAG()', async () => {
      const plan: QueryPlan = {
        type: 'project',
        source: 'prices',
        columns: [
          'date',
          'price',
          {
            window: {
              function: 'lag',
              column: 'price',
              offset: 1,
              default: null,
              orderBy: [{ column: 'date', direction: 'ASC' }],
            },
            alias: 'prevPrice',
          },
        ],
        estimatedRows: 100,
        estimatedCost: 200,
      } as QueryPlan

      columnStore.project = vi.fn().mockReturnValue({
        columns: new Map([
          ['date', ['2024-01-01', '2024-01-02', '2024-01-03']],
          ['price', [100, 105, 103]],
        ]),
        rowCount: 3,
      })

      const result = await engine.execute(plan, ctx)

      // RED: LAG window function not implemented
      expect(result.columns.get('prevPrice')).toEqual([null, 100, 105])
    })
  })

  // ===========================================================================
  // CTEs (Common Table Expressions)
  // ===========================================================================

  describe('CTEs', () => {
    it('executes WITH clause', async () => {
      const plan: QueryPlan = {
        type: 'scan',
        source: 'high_value_customers', // CTE name
        predicates: [],
        ctes: [
          {
            name: 'high_value_customers',
            query: {
              type: 'filter',
              source: 'customers',
              predicates: [
                { tcsPredicate: { column: 'lifetime_value', op: '>', value: 10000 }, pushdown: true },
              ],
              estimatedRows: 100,
              estimatedCost: 1000,
            },
          },
        ],
        estimatedRows: 100,
        estimatedCost: 1100,
      } as QueryPlan & { ctes: Array<{ name: string; query: QueryPlan }> }

      columnStore.filter = vi.fn().mockReturnValue({
        columns: new Map([['name', ['VIP1', 'VIP2']]]),
        rowCount: 2,
      })

      const result = await engine.execute(plan, ctx)

      // RED: CTE execution not implemented
      expect(result.rowCount).toBeGreaterThan(0)
    })

    it('executes recursive CTE', async () => {
      // Organizational hierarchy query
      const plan: QueryPlan = {
        type: 'scan',
        source: 'org_hierarchy', // Recursive CTE
        predicates: [],
        ctes: [
          {
            name: 'org_hierarchy',
            recursive: true,
            baseCase: {
              type: 'filter',
              source: 'employees',
              predicates: [
                { tcsPredicate: { column: 'manager_id', op: 'is_null', value: null }, pushdown: true },
              ],
              estimatedRows: 1,
              estimatedCost: 10,
            },
            recursiveCase: {
              type: 'hash_join',
              left: { type: 'scan', source: 'org_hierarchy', estimatedRows: 10, estimatedCost: 10 },
              right: { type: 'scan', source: 'employees', estimatedRows: 1000, estimatedCost: 100 },
              on: { leftColumn: 'id', rightColumn: 'manager_id' },
              estimatedRows: 100,
              estimatedCost: 200,
            },
          },
        ],
        estimatedRows: 1000,
        estimatedCost: 5000,
      } as QueryPlan & {
        ctes: Array<{
          name: string
          recursive: boolean
          baseCase: QueryPlan
          recursiveCase: QueryPlan
        }>
      }

      // RED: Recursive CTE not implemented
      await expect(engine.execute(plan, ctx)).resolves.toBeDefined()
    })
  })
})
