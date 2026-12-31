import { useState, type InputHTMLAttributes } from 'react';

/**
 * A whole number that is typed over. A press selects what is there, so the first digit replaces it,
 * and the digits stay as they were typed until the field is left.
 */
export function WholeNumberInput({
  value,
  change,
  leave,
  ...field
}: Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'value' | 'onChange'> & {
  value: number | '';
  change: (value: number) => void;
  leave?: () => void;
}) {
  const [typed, setTyped] = useState<string>();
  return (
    <input
      {...field}
      type="number"
      inputMode="numeric"
      value={typed ?? value}
      onFocus={event => event.currentTarget.select()}
      onClick={event => event.currentTarget.select()}
      onChange={event => {
        setTyped(event.target.value);
        change(Math.max(0, Math.trunc(Number(event.target.value))));
      }}
      onBlur={() => {
        setTyped(undefined);
        leave?.();
      }}
    />
  );
}
