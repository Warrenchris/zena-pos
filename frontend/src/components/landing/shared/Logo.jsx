import React from 'react';
import { Link } from 'react-router-dom';
import ZabiLogo from '../../brand/ZabiLogo';

export default function Logo({ className = '', showText = true, size = 'md', ...props }) {
  const heights = {
    sm: 'h-7',
    md: 'h-8',
    lg: 'h-10',
  };
  const h = heights[size] || heights.md;

  return (
    <Link
      to="/"
      className={`inline-flex items-center gap-2.5 group focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:ring-offset-2 focus-visible:ring-offset-app rounded-lg ${className}`}
      aria-label="Zabi One home"
      {...props}
    >
      <ZabiLogo
        variant={showText ? 'horizontal' : 'icon'}
        className={`${h} w-auto text-text-primary transition-transform duration-200 group-hover:scale-[1.02]`}
      />
    </Link>
  );
}
