import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  computeMortgage,
  registerMortgageTools,
  type MortgageBreakdown,
} from '../../src/tools/mortgage.js';
import { createTestHarness, parseToolResult } from '@chrischall/mcp-utils/test';

describe('computeMortgage', () => {
  it('computes the canonical 30-year fixed P&I', () => {
    // $300k loan @ 6% / 30y → $1,798.65/mo (industry standard reference)
    const b = computeMortgage({
      home_price: 300_000,
      down_payment: 0,
      interest_rate: 6,
      loan_term_years: 30,
    });
    expect(b.loan_amount).toBe(300_000);
    expect(b.monthly_principal_interest).toBeCloseTo(1798.65, 1);
  });

  it('defaults to 20% down when neither down field is given', () => {
    const b = computeMortgage({
      home_price: 500_000,
      interest_rate: 5,
    });
    expect(b.down_payment).toBe(100_000);
    expect(b.loan_amount).toBe(400_000);
  });

  it('honors down_payment_percent', () => {
    const b = computeMortgage({
      home_price: 500_000,
      down_payment_percent: 10,
      interest_rate: 5,
    });
    expect(b.down_payment).toBe(50_000);
    expect(b.loan_amount).toBe(450_000);
    expect(b.ltv_percent).toBe(90);
  });

  it('handles a 0% interest rate without divide-by-zero', () => {
    const b = computeMortgage({
      home_price: 240_000,
      down_payment: 0,
      interest_rate: 0,
      loan_term_years: 20,
    });
    // 240_000 / 240 months = 1000/mo
    expect(b.monthly_principal_interest).toBe(1000);
    expect(b.total_interest_paid).toBe(0);
  });

  it('rolls property tax and insurance into the monthly total', () => {
    const b = computeMortgage({
      home_price: 500_000,
      down_payment_percent: 20,
      interest_rate: 6,
      property_tax_annual: 6_000,
      insurance_annual: 1_200,
      hoa_monthly: 250,
    });
    expect(b.monthly_property_tax).toBe(500); // 6000/12
    expect(b.monthly_insurance).toBe(100); // 1200/12
    expect(b.monthly_hoa).toBe(250);
    expect(b.monthly_total).toBeCloseTo(
      b.monthly_principal_interest + 500 + 100 + 250,
      1
    );
  });

  it('translates property_tax_rate to a monthly figure', () => {
    const b = computeMortgage({
      home_price: 400_000,
      interest_rate: 5,
      property_tax_rate: 1.2, // 1.2% annually
    });
    // 400_000 * 0.012 / 12 = 400/mo
    expect(b.monthly_property_tax).toBe(400);
  });

  it('only applies PMI when LTV > 80%', () => {
    const above = computeMortgage({
      home_price: 400_000,
      down_payment_percent: 10, // LTV 90%
      interest_rate: 6,
      pmi_rate: 0.5,
    });
    const below = computeMortgage({
      home_price: 400_000,
      down_payment_percent: 20, // LTV 80%
      interest_rate: 6,
      pmi_rate: 0.5,
    });
    expect(above.monthly_pmi).toBeGreaterThan(0);
    expect(below.monthly_pmi).toBe(0);
  });

  it('rejects non-positive home_price', () => {
    expect(() =>
      computeMortgage({ home_price: 0, interest_rate: 5 })
    ).toThrow(/home_price/);
  });

  it('rejects negative interest_rate', () => {
    expect(() =>
      computeMortgage({ home_price: 100_000, interest_rate: -1 })
    ).toThrow(/interest_rate/);
  });

  it('rejects zero or negative loan_term_years', () => {
    expect(() =>
      computeMortgage({
        home_price: 100_000,
        interest_rate: 5,
        loan_term_years: 0,
      })
    ).toThrow(/loan_term_years/);
  });

  it('echoes home_price (realty-core superset field) alongside the legacy shape', () => {
    // The calculator now delegates to realty-core's `calculateMortgage`,
    // whose `MortgageBreakdown` is a superset that adds `home_price`.
    // Verify the input price is echoed back while the legacy fields are
    // unchanged.
    const b = computeMortgage({
      home_price: 450_000,
      down_payment_percent: 20,
      interest_rate: 6,
    });
    expect((b as MortgageBreakdown & { home_price: number }).home_price).toBe(
      450_000
    );
    expect(b.loan_amount).toBe(360_000);
    expect(b.ltv_percent).toBe(80);
  });
});

describe('redfin_calculate_mortgage tool', () => {
  let harness: Awaited<ReturnType<typeof createTestHarness>>;
  beforeAll(async () => {
    harness = await createTestHarness((server) => registerMortgageTools(server));
  });
  afterAll(async () => {
    await harness.close();
  });

  it('returns a full PITI breakdown via the MCP boundary', async () => {
    const result = await harness.callTool('redfin_calculate_mortgage', {
      home_price: 500_000,
      down_payment_percent: 20,
      interest_rate: 6,
      loan_term_years: 30,
      property_tax_annual: 6_000,
      insurance_annual: 1_200,
    });
    expect(result.isError).toBeFalsy();
    const parsed = parseToolResult<{
      loan_amount: number;
      monthly_principal_interest: number;
      monthly_total: number;
    }>(result);
    expect(parsed.loan_amount).toBe(400_000);
    expect(parsed.monthly_principal_interest).toBeGreaterThan(0);
    expect(parsed.monthly_total).toBeGreaterThan(
      parsed.monthly_principal_interest
    );
  });
});

describe('redfin_calculate_mortgage schema caps (realty-core shared registrar, fleet-audit#1090)', () => {
  it('advertises loan_term_years.maximum = MAX_LOAN_TERM_YEARS', async () => {
    const { MAX_LOAN_TERM_YEARS } = await import('@chrischall/realty-core');
    const { registerMortgageTools } = await import('../../src/tools/mortgage.js');
    const { createTestHarness } = await import('@chrischall/mcp-utils/test');
    const th = await createTestHarness((server) => registerMortgageTools(server));
    try {
      const { tools } = await th.client.listTools();
      const props = tools.find((t) => t.name === 'redfin_calculate_mortgage')!.inputSchema
        .properties as Record<string, { maximum?: number }>;
      expect(props.loan_term_years.maximum).toBe(MAX_LOAN_TERM_YEARS);
    } finally {
      await th.close();
    }
  });
});
