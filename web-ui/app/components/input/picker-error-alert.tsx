export function PickerErrorAlert({ error }: { error: string | null }) {
  if (!error) return null;
  return (
    <div className="rounded-[var(--ds-radius-md)] bg-[var(--ds-danger-bg)] px-2.5 py-2 text-xs text-[var(--ds-danger)]">
      {error}
    </div>
  );
}
