import { useEffect, useState } from 'react';

// Keep the closing animation mounted but inert. Reopening cancels removal.
export function usePresence(open: boolean) {
  const [mounted, setMounted] = useState(open);
  useEffect(() => {
    if (open) {
      setMounted(true);
      return;
    }
    const timeout = setTimeout(() => setMounted(false), 180);
    return () => clearTimeout(timeout);
  }, [open]);
  return open || mounted;
}
