import React from 'react';
import Button from './Button';

/**
 * PageHeader — Clean header component for enterprise SaaS screens
 * Follows mathematical typography scale: H1 32px (-0.02em tracking)
 */
export default function PageHeader({
  title,
  description,
  primaryAction,
  secondaryActions,
  breadcrumbs,
  className = '',
}) {
  return (
    <div className={`mb-6 flex min-w-0 flex-col gap-4 sm:flex-row sm:items-center sm:justify-between ${className}`}>
      <div className="min-w-0 flex-1">
        {breadcrumbs && (
          <nav aria-label="Breadcrumb" className="mb-2">
            <ol className="flex flex-wrap items-center gap-x-2 gap-y-1 text-caption font-medium text-text-muted">
              {breadcrumbs.map((crumb, idx) => (
                <li key={idx} className="flex items-center gap-2">
                  {idx > 0 && <span aria-hidden="true" className="text-text-muted/60">/</span>}
                  {crumb.href ? (
                    <a href={crumb.href} className="hover:text-text-primary transition-colors">
                      {crumb.label}
                    </a>
                  ) : (
                    <span className="text-text-primary font-semibold">{crumb.label}</span>
                  )}
                </li>
              ))}
            </ol>
          </nav>
        )}

        <h1 className="break-words text-h1 font-bold text-text-primary tracking-tight">
          {title}
        </h1>

        {description && (
          <p className="text-body text-text-secondary mt-1 max-w-3xl">
            {description}
          </p>
        )}
      </div>

      {(primaryAction || secondaryActions) && (
        <div className="flex w-full min-w-0 flex-wrap items-center gap-2 sm:w-auto sm:shrink-0">
          {secondaryActions}
          {primaryAction && (
            <Button
              variant="primary"
              size="md"
              leftIcon={primaryAction.icon}
              onClick={primaryAction.onClick}
              loading={primaryAction.loading}
              disabled={primaryAction.disabled}
              className="w-full sm:w-auto"
            >
              {primaryAction.label}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
