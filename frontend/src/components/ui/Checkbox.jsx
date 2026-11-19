import React, { useId } from 'react';

/**
 * Checkbox — Clean enterprise checkbox primitive with label, focus ring, helper & error texts
 */
export default function Checkbox({
  id: customId,
  name,
  label,
  checked,
  defaultChecked,
  onChange,
  error,
  helperText,
  required = false,
  disabled = false,
  className = '',
  containerClassName = '',
  ...props
}) {
  const generatedId = useId();
  const inputId = customId || generatedId;
  const helperId = `${inputId}-helper`;
  const errorId = `${inputId}-error`;

  const ariaDescribedBy = [
    error ? errorId : null,
    helperText ? helperId : null
  ].filter(Boolean).join(' ') || undefined;

  const isControlled = checked !== undefined;

  return (
    <div className={`flex flex-col gap-1 ${containerClassName}`}>
      <div className="flex items-start gap-2.5">
        <div className="flex items-center h-5 mt-0.5">
          <input
            id={inputId}
            name={name}
            type="checkbox"
            {...(isControlled ? { checked, onChange: onChange || (() => {}) } : { defaultChecked, onChange })}
            disabled={disabled}
            required={required}
            aria-invalid={error ? 'true' : undefined}
            aria-required={required ? 'true' : undefined}
            aria-describedby={ariaDescribedBy}
            className={`
              h-4 w-4 rounded
              bg-surface text-primary
              border transition duration-150 ease-in-out
              focus:ring-2 focus:ring-primary/30 focus:ring-offset-0 focus:outline-none
              disabled:opacity-60 disabled:cursor-not-allowed cursor-pointer
              ${error ? 'border-danger focus:ring-danger/30' : 'border-border-default hover:border-border-hover'}
              ${className}
            `}
            {...props}
          />
        </div>
        {label && (
          <label
            htmlFor={inputId}
            className={`
              text-small select-none leading-relaxed cursor-pointer
              ${disabled ? 'text-text-disabled cursor-not-allowed' : 'text-text-primary'}
            `}
          >
            {label}
            {required && <span className="text-danger ml-1" aria-hidden="true">*</span>}
          </label>
        )}
      </div>

      {error && (
        <p id={errorId} role="alert" className="text-caption text-danger font-medium pl-6.5">
          {error}
        </p>
      )}

      {!error && helperText && (
        <p id={helperId} className="text-caption text-text-muted pl-6.5">
          {helperText}
        </p>
      )}
    </div>
  );
}
