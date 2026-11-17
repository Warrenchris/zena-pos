import React, { useEffect, useState, useCallback } from 'react';
import { Link } from 'react-router-dom';
import api from '../services/api';
import aiService from '../services/ai.service';
import { formatCurrency } from '../utils/formatters';
import {
  PageHeader, PanelSkeleton, PanelError, DemoDataBanner, AiHealthCard, formatPercent
} from '../components/ai/shared';

function MetricCard({ label, value, hint }) {
  return (
    <div className="bg-surface border border-border-default rounded-2xl shadow-floating p-5 text-text-primary">
      <p className="text-xs uppercase tracking-wider text-text-secondary font-semibold">{label}</p>
      <p className="text-2xl font-bold text-text-primary mt-1">{value}</p>
      {hint && <p className="text-xs text-text-muted mt-1">{hint}</p>}
    </div>
  );
}

export default function FinancialAnalysis() {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [metrics, setMetrics] = useState(null);
  const [insights, setInsights] = useState([]);
  const [shopSummary, setShopSummary] = useState(null);
  const [isUsingDemoData, setIsUsingDemoData] = useState(false);
  const [aiError, setAiError] = useState(null);
  const [health, setHealth] = useState({ ok: null, details: null });

  const fetchHealth = useCallback(async () => {
    try {
      const res = await aiService.status();
      setHealth({ ok: true, details: res.data });
    } catch (err) {
      setHealth({ ok: false, details: err.response?.data || err.message });
    }
  }, []);

  const loadFinancialData = useCallback(async () => {
    setLoading(true);
    setError(null);
    setIsUsingDemoData(false);
    setAiError(null);
    try {
      await fetchHealth();

      const [statsResp, shopResp, revenueResp, expenseStatsResp, pnlResp] = await Promise.all([
        api.get('/api/dashboard/stats').then((r) => r.data).catch(() => null),
        api.get('/api/shop/me').then((r) => r.data).catch(() => null),
        api.get('/api/insights/monthly-revenue').then((r) => r.data).catch(() => null),
        api.get('/api/expenses/statistics').then((r) => r.data).catch(() => null),
        api.get('/api/reports/profit-loss').then((r) => r.data).catch(() => null),
      ]);

      const revenueHistory = revenueResp?.dates ? revenueResp.dates.map((date, idx) => ({
        date,
        value: parseFloat(revenueResp.values[idx] || 0)
      })) : [];

      const costHistory = expenseStatsResp?.monthlyTrend ? expenseStatsResp.monthlyTrend.map((item) => ({
        date: item.month,
        value: parseFloat(item.total || 0)
      })) : [];

      let totalRevenue = revenueHistory.reduce((sum, x) => sum + (x.value || 0), 0);
      let totalCosts = costHistory.reduce((sum, x) => sum + (x.value || 0), 0);

      // Fallback to stats totalIncome if monthly revenue history sum is 0 but sales exist
      if (totalRevenue === 0 && statsResp?.totalIncome > 0) {
        totalRevenue = statsResp.totalIncome;
      }

      const pnlRevenue = pnlResp?.revenue;
      const pnlCogs = pnlResp?.cogs;
      const pnlExpenses = pnlResp?.operatingExpenses ?? pnlResp?.totalExpenses;

      const finalRevenue = (pnlRevenue !== undefined && pnlRevenue !== null && pnlRevenue > 0) ? pnlRevenue : totalRevenue;
      const finalCogs = (pnlCogs !== undefined && pnlCogs !== null) ? pnlCogs : 0;
      const finalExpenses = (pnlExpenses !== undefined && pnlExpenses !== null) ? pnlExpenses : (expenseStatsResp?.totalExpenses || 0);

      setShopSummary({
        shopName: shopResp?.name || 'Your shop',
        totalRevenue: finalRevenue,
        totalCosts: finalExpenses,
        monthsTracked: revenueResp?.dates?.length ?? (finalRevenue > 0 ? 1 : 0),
      });

      const hasRealData = finalRevenue > 0 || (shopResp?.financials && shopResp.financials.revenue > 0);

      if (hasRealData) {
        const fmPayload = shopResp?.financials || {
          revenue: finalRevenue,
          costs: finalCogs,
          expenses: finalExpenses,
          assets: shopResp?.assets || 0,
          liabilities: shopResp?.liabilities || 0,
          inventory_value: pnlResp?.inventoryValue || 0,
          date: new Date().toISOString(),
        };
        setIsUsingDemoData(false);

        const fm = await aiService.analyzeFinancial(fmPayload).then((r) => r.data).catch((err) => {
          setAiError(err.response?.data?.error || err.message);
          return null;
        });
        setMetrics(fm);
      } else {
        // Brand new shop or zero sales recorded yet
        setIsUsingDemoData(false);
        setAiError('No sales or expense transactions recorded yet. Ratios will calculate automatically once POS sales are completed.');
        setMetrics({
          gross_profit_margin: null,
          net_profit_margin: null,
          current_ratio: (shopResp?.assets && shopResp?.liabilities && shopResp.liabilities > 0)
            ? (shopResp.assets / shopResp.liabilities)
            : null,
          inventory_turnover: null,
        });
      }

      const insightsData = await api.get('/api/insights').then((r) => r.data).catch(() => null);
      const rawInsights = insightsData?.recommendations || [];
      const formattedInsights = rawInsights.map(ins => {
        let recs = [];
        if (Array.isArray(ins.details)) {
          recs = ins.details.map(detail => {
            if (typeof detail === 'string') return detail;
            if (detail && typeof detail === 'object') {
              if (detail.daysToDeplete !== undefined) {
                return `${detail.name || 'Product'}: Depleting in ${detail.daysToDeplete} days`;
              }
              if (detail.currentStock !== undefined) {
                return `${detail.name || 'Product'}: ${detail.currentStock} units left (Reorder point: ${detail.reorderPoint ?? 'N/A'})`;
              }
              if (detail.profit !== undefined) {
                return `Profit: ${formatCurrency(detail.profit)}`;
              }
              if (detail.category !== undefined && detail.amount !== undefined) {
                return `${detail.category}: ${formatCurrency(detail.amount)}`;
              }
              if (detail.name) return detail.name;
              return JSON.stringify(detail);
            }
            return String(detail);
          });
        }
        return {
          type: ins.insight_type || ins.type || 'Insight',
          message: ins.description || ins.message || '',
          recommendations: recs
        };
      });
      setInsights(formattedInsights);
    } catch (err) {
      setError(err.response?.data?.error || err.message);
    } finally {
      setLoading(false);
    }
  }, [fetchHealth]);

  useEffect(() => {
    loadFinancialData();
  }, [loadFinancialData]);

  return (
    <div className="space-y-6 py-4">
      <PageHeader
        title="Financial Analysis"
        description="Profitability ratios, liquidity metrics, and AI-generated recommendations for your business."
      />

      <DemoDataBanner
        message={isUsingDemoData ? 'Some figures are estimated because live financial data is limited.' : null}
        error={aiError}
      />

      {error && <PanelError message={error} onRetry={loadFinancialData} />}

      {loading && <PanelSkeleton />}

      {!loading && !error && (
        <>
          {shopSummary && (
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <MetricCard label="Shop" value={shopSummary.shopName} />
              <MetricCard label="Revenue (tracked)" value={formatCurrency(shopSummary.totalRevenue)} />
              <MetricCard
                label="Data window"
                value={`${shopSummary.monthsTracked} ${shopSummary.monthsTracked === 1 ? 'month' : 'months'}`}
                hint="Based on dashboard history"
              />
            </div>
          )}

          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
            <div className="lg:col-span-2 bg-surface border border-border-default rounded-2xl shadow-floating p-6 text-text-primary">
              <h2 className="text-lg font-bold text-primary mb-4">Key Financial Ratios</h2>
              {!metrics && (
                <p className="text-sm text-text-muted">No financial metrics recorded yet. Complete sales in POS to calculate live ratios.</p>
              )}
              {metrics && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <MetricCard
                    label="Gross Profit Margin"
                    value={metrics.gross_profit_margin != null ? `${Number(metrics.gross_profit_margin).toFixed(1)}%` : "N/A"}
                    hint={metrics.gross_profit_margin != null ? "Gross margin ratio" : "No sales recorded yet"}
                  />
                  <MetricCard
                    label="Net Profit Margin"
                    value={metrics.net_profit_margin != null ? `${Number(metrics.net_profit_margin).toFixed(2)}%` : "N/A"}
                    hint={metrics.net_profit_margin != null ? "Net margin after operating expenses" : "No sales recorded yet"}
                  />
                  <MetricCard
                    label="Current Ratio"
                    value={metrics.current_ratio != null ? Number(metrics.current_ratio).toFixed(2) : "N/A"}
                    hint={metrics.current_ratio != null ? "Liquidity (assets / liabilities)" : (metrics.data_quality_warnings?.find(w => w.includes('current_ratio')) || "No liabilities or assets details")}
                  />
                  <MetricCard
                    label="Inventory Turnover"
                    value={metrics.inventory_turnover != null ? `${Number(metrics.inventory_turnover).toFixed(2)}x` : "N/A"}
                    hint={metrics.inventory_turnover_note || "Requires direct inventory value"}
                  />
                  <MetricCard
                    label="Quick Ratio"
                    value={metrics.quick_ratio != null ? Number(metrics.quick_ratio).toFixed(2) : "N/A"}
                    hint={metrics.quick_ratio_note || "Cash + receivables / liabilities"}
                  />
                  <MetricCard
                    label="Debt to Equity"
                    value={metrics.debt_to_equity != null ? Number(metrics.debt_to_equity).toFixed(2) : "N/A"}
                    hint={metrics.debt_to_equity != null ? "Financial leverage ratio" : (metrics.data_quality_warnings?.find(w => w.includes('debt_to_equity')) || "No balance sheet data")}
                  />
                  <MetricCard
                    label="Operating Expense Ratio"
                    value={metrics.operating_expense_ratio != null ? `${Number(metrics.operating_expense_ratio).toFixed(1)}%` : "N/A"}
                    hint={metrics.operating_expense_ratio_note || "Operating expenses / net revenue"}
                  />
                  {metrics.return_on_assets != null && (
                    <MetricCard
                      label="Return on Assets (ROA)"
                      value={`${Number(metrics.return_on_assets).toFixed(1)}%`}
                      hint="Net profit / total assets"
                    />
                  )}
                  {metrics.cash_conversion_cycle != null && (
                    <MetricCard
                      label="Cash Conversion Cycle"
                      value={`${Number(metrics.cash_conversion_cycle).toFixed(0)} days`}
                      hint={metrics.cash_conversion_cycle_note || "Days to convert inventory to cash"}
                    />
                  )}
                  {metrics.data_quality_warnings?.length > 0 && (
                    <div className="sm:col-span-2 bg-yellow-50 border border-yellow-200 rounded-xl p-3">
                      <p className="text-xs font-semibold text-yellow-700 mb-1">Data quality notes</p>
                      <ul className="text-xs text-yellow-600 space-y-0.5 list-disc list-inside">
                        {metrics.data_quality_warnings.map((w, i) => <li key={i}>{w}</li>)}
                      </ul>
                    </div>
                  )}
                </div>
              )}
            </div>

            <div className="space-y-4">
              <AiHealthCard health={health} onRefresh={fetchHealth} loading={loading} />
              <div className="bg-surface border border-border-default rounded-2xl shadow-floating p-5 text-sm text-text-secondary space-y-3">
                <p className="font-bold text-primary">Related analytics</p>
                <p>
                  <Link to="/ai/forecasting" className="inline-flex items-center min-h-[44px] text-primary font-medium hover:underline">Sales Forecasting</Link>
                  {' — '}revenue projections
                </p>
                <p>
                  <Link to="/ai/insights" className="inline-flex items-center min-h-[44px] text-primary font-medium hover:underline">Market Insights</Link>
                  {' — '}segments and anomalies
                </p>
              </div>
            </div>
          </div>

          <div className="bg-surface border border-border-default rounded-2xl shadow-floating p-6 text-text-primary">
            <h2 className="text-lg font-bold text-primary mb-4">Business Recommendations</h2>
            {insights.length === 0 && (
              <p className="text-sm text-text-muted">No recommendations returned yet.</p>
            )}
            {insights.length > 0 && (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {insights.map((ins, idx) => (
                  <div key={idx} className="bg-surface-2 border border-border-default rounded-xl p-4 text-text-primary">
                    <p className="font-semibold text-primary">{ins?.type || 'Insight'}</p>
                    <p className="text-sm text-text-secondary mt-1">{ins?.message || ''}</p>
                    {ins?.recommendations?.length > 0 && (
                      <ul className="text-xs text-text-secondary mt-2 list-disc list-inside space-y-1">
                        {ins.recommendations.map((r, i) => <li key={i}>{r}</li>)}
                      </ul>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
