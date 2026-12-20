import { useEffect, useState } from "react";
import { CheckIcon, WindowCopyIcon } from "../../icons";

export function WorkspaceGroupCopyNameButton({ name, className }: {
  name: string;
  className?: string;
}) {
  const [result, setResult] = useState<{ name: string; copied: boolean } | null>(null);
  const current = result?.name === name ? result : null;
  const feedback = current ? (current.copied ? "Group name copied" : "Could not copy group name") : "";

  useEffect(() => {
    if (!result) return;
    const timer = window.setTimeout(() => setResult(null), 2000);
    return () => window.clearTimeout(timer);
  }, [result]);

  const copyName = async () => {
    try {
      await navigator.clipboard.writeText(name);
      setResult({ name, copied: true });
    } catch {
      setResult({ name, copied: false });
    }
  };

  return (
    <>
      <button
        type="button"
        className={className}
        aria-label={`Copy ${name} group name`}
        title={feedback || "Copy group name"}
        onClick={() => void copyName()}
      >
        {current?.copied ? <CheckIcon /> : <WindowCopyIcon />}
      </button>
      <span className="workspace-sr-only" role="status">{feedback}</span>
    </>
  );
}
