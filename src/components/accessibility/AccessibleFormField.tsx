/**
 * Accessible form field wrapper component.
 * Standardizes form field accessibility across the application.
 */

import React, { ReactNode } from 'react';
import { getFormFieldAriaAttrs, renderErrorMessage, renderLabel } from '@/lib/accessibility/formHelpers';

export interface AccessibleFormFieldProps {
  fieldId: string;
  label: string;
  children: ReactNode;
  error?: string;
  helpText?: string;
  isRequired?: boolean;
  className?: string;
}

export function AccessibleFormField({
  fieldId,
  label,
  children,
  error,
  helpText,
  isRequired,
  className = '',
}: AccessibleFormFieldProps) {
  const hasError = !!error;
  const helpTextId = helpText ? `${fieldId}-hint` : undefined;
  const ariaAttrs = getFormFieldAriaAttrs({
    fieldId,
    hasError,
    errorMessage: error,
    helpTextId,
    isRequired,
  });

  return (
    <div className={`space-y-2 ${className}`}>
      <label {...renderLabel(fieldId, label, isRequired)}>
        {label}
        {isRequired && <span aria-hidden="true" className="ml-1 text-red-400">*</span>}
      </label>

      {/* Clone children and inject aria attributes */}
      {React.isValidElement(children)
        ? React.cloneElement(children as React.ReactElement<any>, { id: fieldId, ...ariaAttrs })
        : children}

      {hasError && error && (
        <div {...renderErrorMessage(fieldId, error)}>
          {error}
        </div>
      )}

      {helpText && !hasError && (
        <div id={helpTextId} className="mt-1 text-xs text-slate-400">
          {helpText}
        </div>
      )}
    </div>
  );
}

export default AccessibleFormField;
