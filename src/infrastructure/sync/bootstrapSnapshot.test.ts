import { describe, expect, it } from 'vitest';
import { assertCustomerBootstrapRowsHaveNames } from './bootstrapSnapshot';

describe('customer bootstrap name integrity', () => {
  it('accepts complete authoritative customer rows', () => {
    expect(() => assertCustomerBootstrapRowsHaveNames([{ id: 'c1', name: 'مؤيد العطاونة' }])).not.toThrow();
  });

  it.each([null, '', '   ', undefined])('rejects a missing or blank name (%s) before cache replacement', (name) => {
    expect(() => assertCustomerBootstrapRowsHaveNames([{ id: 'c1', name }])).toThrow('BOOTSTRAP_CUSTOMER_NAME_MISSING');
  });
});
