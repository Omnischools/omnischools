"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { emailReceipt } from "@/lib/actions/fees";

/**
 * "Email" action on a payment's receipt card. Sends the receipt PDF to the student's primary
 * guardian via the `emailReceipt` server action. Disabled (with an explanatory tooltip) when no
 * guardian email is on file; a voided receipt hides the whole control at the call site.
 */
export function EmailReceiptButton({
  paymentId,
  guardianEmail,
}: {
  paymentId: string;
  guardianEmail: string | null;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const hasEmail = Boolean(guardianEmail && guardianEmail.trim());

  function send() {
    if (!hasEmail || pending || sent) return;
    setError(null);
    startTransition(async () => {
      const res = await emailReceipt({ paymentId });
      if (res.ok) {
        setSent(true);
        router.refresh();
      } else {
        setError(res.error);
      }
    });
  }

  if (sent) {
    return (
      <span className="rounded-md border border-border-2 px-2.5 py-1 text-xs font-semibold text-navy-3">
        Emailed ✓
      </span>
    );
  }

  return (
    <span className="relative inline-flex flex-col items-end">
      <button
        type="button"
        onClick={send}
        disabled={!hasEmail || pending}
        title={
          hasEmail ? "Email this receipt to the parent" : "No email address on file for this parent"
        }
        className={
          hasEmail
            ? "rounded-md border border-border-2 px-2.5 py-1 text-xs font-semibold text-navy transition-colors hover:border-gold-soft disabled:opacity-60"
            : "cursor-not-allowed rounded-md border border-border-2 px-2.5 py-1 text-xs font-semibold text-navy-3 opacity-60"
        }
      >
        {pending ? "Sending…" : "Email"}
      </button>
      {error && <span className="mt-1 text-[11px] font-medium text-terra">{error}</span>}
    </span>
  );
}
