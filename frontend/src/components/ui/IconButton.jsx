import React from 'react';

/**
 * Icon-only button with a guaranteed 44x44px touch target (WCAG 2.5.5 / iOS HIG).
 * Always pass `label` so the button has an accessible name.
 */
const IconButton = React.forwardRef(function IconButton(
  { icon: Icon, label, className = '', iconClassName = 'h-5 w-5', type = 'button', ...props },
  ref
) {
  return (
    <button
      ref={ref}
      type={type}
      aria-label={label}
      title={label}
      className={`touch-target inline-flex items-center justify-center p-2.5 rounded-xl text-text-muted hover:text-text-primary hover:bg-surface-2 transition-colors focus:outline-none focus:ring-2 focus:ring-primary/40 disabled:opacity-50 disabled:cursor-not-allowed ${className}`}
      {...props}
    >
      <Icon className={iconClassName} aria-hidden="true" />
    </button>
  );
});

export default IconButton;
