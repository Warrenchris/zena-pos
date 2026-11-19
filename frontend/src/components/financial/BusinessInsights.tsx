import React, { useState } from 'react';
import { LightBulbIcon, ExclamationTriangleIcon, ChartBarIcon } from '@heroicons/react/24/outline';
import {
  AreaChart,
  Area,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer
} from 'recharts';
import { type Insight, type Alert, type Recommendation, type TrendData } from './types';
// @ts-ignore
import { formatCurrency } from '../../utils/formatters';

interface RecommendationCardProps {
  recommendation: Recommendation;
}

interface AlertCardProps {
  alert: Alert;
}

interface TrendCardProps {
  trends: TrendData[];
}

interface BusinessInsightsProps {
  insights: Insight | null;
}

const RecommendationCard = ({ recommendation }: RecommendationCardProps): JSX.Element => {
  const getBorderColor = (priority: Recommendation['priority']) => {
    switch (priority) {
      case 'HIGH':
        return 'border-red-500';
      case 'MEDIUM':
        return 'border-yellow-500';
      case 'LOW':
        return 'border-green-500';
      default:
        return 'border-blue-500';
    }
  };

  return (
    <div className={`min-w-0 p-3 sm:p-4 mb-3 sm:mb-4 border-l-4 ${getBorderColor(recommendation.priority)} bg-brand-gray text-gray-200 rounded-lg shadow border border-zana-borderTint`}>
      <div className="flex min-w-0 items-start gap-2 sm:gap-3">
        <LightBulbIcon className="mt-0.5 h-5 w-5 shrink-0 text-yellow-500 sm:h-6 sm:w-6" />
        <div className="min-w-0 flex-1 break-words">
          <h3 className="text-base font-semibold sm:text-lg">{recommendation.type}</h3>
          <p className="mt-1 break-words text-gray-400">{recommendation.message}</p>
          {Array.isArray(recommendation.details) && (
            <ul className="mt-2 space-y-1">
              {recommendation.details.map((detail: any, index: number) => (
                <li key={index} className="break-words text-sm text-gray-500">
                  {detail.daysToDeplete !== undefined ? (
                    `${detail.name}: Depleting in ${detail.daysToDeplete} days`
                  ) : detail.currentStock !== undefined ? (
                    `${detail.name}: ${detail.currentStock} units (Reorder point: ${detail.reorderPoint ?? 'N/A'})`
                  ) : detail.profit !== undefined ? (
                    `Profit: ${formatCurrency(detail.profit)}`
                  ) : detail.name ? (
                    `${detail.name}`
                  ) : detail.category ? (
                    `${detail.category}: ${formatCurrency(detail.amount)}`
                  ) : (
                    JSON.stringify(detail)
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
};

const AlertCard = ({ alert }: AlertCardProps): JSX.Element => {
  const getBorderColor = (severity: Alert['severity']) => {
    switch (severity) {
      case 'HIGH':
        return 'border-red-500';
      case 'MEDIUM':
        return 'border-yellow-500';
      case 'LOW':
        return 'border-blue-500';
      default:
        return 'border-brand-yellow';
    }
  };

  const getReadableType = (type: string) => {
    switch (type) {
      case 'sales_anomaly':
        return 'Unusual Sales Pattern';
      case 'INVENTORY':
        return 'Critical Stock Alert';
      case 'SALES':
        return 'Sales Performance Alert';
      default:
        return type;
    }
  };

  const title = alert.title || getReadableType(alert.type);
  const description = alert.description || alert.message || '';

  return (
    <div className={`min-w-0 p-3 sm:p-4 mb-3 sm:mb-4 border-l-4 ${getBorderColor(alert.severity)} bg-brand-gray text-gray-200 rounded-lg shadow border border-zana-borderTint`}>
      <div className="flex min-w-0 items-start gap-2 sm:gap-3">
        <ExclamationTriangleIcon className="mt-0.5 h-5 w-5 shrink-0 text-red-500 sm:h-6 sm:w-6" />
        <div className="min-w-0 flex-1 break-words">
          <h3 className="text-base font-semibold sm:text-lg">{title}</h3>
          {description && <p className="mt-1 break-words text-gray-400">{description}</p>}
          
          {alert.recommendation && (
            <p className="mt-2 break-words text-sm text-brand-yellow font-medium">
              Recommendation: {alert.recommendation}
            </p>
          )}

          {alert.details && (
            <div className="mt-2 space-y-1">
              {Array.isArray(alert.details) ? (
                alert.details.map((detail: any, index: number) => (
                  <p key={index} className="break-words text-xs text-gray-500">
                    {detail.name ? `${detail.name}: Current stock ${detail.currentStock} units` : JSON.stringify(detail)}
                  </p>
                ))
              ) : typeof alert.details === 'object' ? (
                Object.entries(alert.details).map(([key, value]) => (
                  <p key={key} className="break-words text-xs text-gray-500">
                    {`${key}: ${value}`}
                  </p>
                ))
              ) : (
                <p className="break-words text-xs text-gray-500">{String(alert.details)}</p>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

const TrendCard = ({ trends }: TrendCardProps): JSX.Element | null => {
  if (!trends.length) return null;

  const chartData = trends.map(t => ({
    date: new Date(t.date).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
    sales: typeof t.totalSales === 'string' ? parseFloat(t.totalSales) : Number(t.totalSales)
  }));

  const CustomTooltip = ({ active, payload, label }: any) => {
    if (active && payload && payload.length) {
      return (
        <div className="bg-brand-black p-3 rounded-lg border border-zana-borderTint shadow-xl text-gray-200">
          <p className="font-semibold text-brand-yellow">{label}</p>
          <p className="text-sm text-gray-300 mt-1">
            Sales: {formatCurrency(payload[0].value)}
          </p>
        </div>
      );
    }
    return null;
  };

  return (
    <div className="min-w-0 p-4 sm:p-6 mb-3 sm:mb-4 bg-brand-gray border border-zana-borderTint text-gray-200 rounded-lg shadow">
      <div className="flex min-w-0 items-center gap-2 mb-4">
        <ChartBarIcon className="h-5 w-5 shrink-0 text-brand-yellow sm:h-6 sm:w-6" />
        <h3 className="min-w-0 break-words text-base font-semibold text-brand-yellow sm:text-lg">Sales Trends</h3>
      </div>
      <div className="h-56 w-full min-w-0 sm:h-64">
        <ResponsiveContainer width="100%" height="100%">
          <AreaChart data={chartData} margin={{ top: 10, right: 10, left: 0, bottom: 0 }}>
            <defs>
              <linearGradient id="salesGradient" x1="0" y1="0" x2="0" y2="1">
                <stop offset="5%" stopColor="#eab308" stopOpacity={0.3} />
                <stop offset="95%" stopColor="#eab308" stopOpacity={0} />
              </linearGradient>
            </defs>
            <CartesianGrid strokeDasharray="3 3" stroke="#2a2e39" />
            <XAxis
              dataKey="date"
              stroke="#9ca3af"
              fontSize={11}
              tickLine={false}
            />
            <YAxis
              width={56}
              stroke="#9ca3af"
              fontSize={10}
              tickLine={false}
              tickFormatter={(value) => value >= 1000000 ? formatCurrency(value / 1000000) + 'M' : value >= 1000 ? formatCurrency(value / 1000) + 'k' : formatCurrency(value)}
            />
            <Tooltip content={<CustomTooltip />} />
            <Area
              type="monotone"
              dataKey="sales"
              stroke="#eab308"
              strokeWidth={2}
              fill="url(#salesGradient)"
            />
          </AreaChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
};

const BusinessInsights: React.FC<BusinessInsightsProps> = ({ insights }) => {
  const [showAllRecommendations, setShowAllRecommendations] = useState(false);

  if (!insights) return null;

  const recommendations = insights.recommendations || [];
  const visibleRecommendations = showAllRecommendations
    ? recommendations
    : recommendations.slice(0, 5);

  return (
    <div className="min-w-0 space-y-4 sm:space-y-6">
      {insights.alerts.length > 0 && (
        <div>
          <h2 className="mb-4 text-base font-semibold text-brand-yellow sm:text-xl">Alerts</h2>
          {insights.alerts.map((alert, index) => (
            <AlertCard key={index} alert={alert} />
          ))}
        </div>
      )}

      {recommendations.length > 0 && (
        <div className="min-w-0">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-base font-semibold text-brand-yellow sm:text-xl">Recommendations</h2>
            {recommendations.length > 5 && (
              <button
                type="button"
                onClick={() => setShowAllRecommendations((current) => !current)}
                aria-expanded={showAllRecommendations}
                className="inline-flex min-h-10 items-center rounded-lg border border-zana-borderTint px-3 py-2 text-sm font-semibold text-brand-yellow transition-colors hover:bg-brand-black/40 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-yellow/60"
              >
                {showAllRecommendations ? 'Show less' : `Show all (${recommendations.length})`}
              </button>
            )}
          </div>
          {visibleRecommendations.map((recommendation, index) => (
            <RecommendationCard key={`${recommendation.type}-${index}`} recommendation={recommendation} />
          ))}
        </div>
      )}

      {insights.trends.length > 0 && (
        <div>
          <h2 className="mb-4 text-base font-semibold text-brand-yellow sm:text-xl">Trends</h2>
          <TrendCard trends={insights.trends} />
        </div>
      )}
    </div>
  );
};

export default BusinessInsights;