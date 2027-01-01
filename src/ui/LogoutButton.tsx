"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { LogOut } from "lucide";
import Icon from "@/ui/Icon";
import { sendJson } from "@/ui/api";

// withIcon: the icon sits inside the button, so it is clickable too
export default function LogoutButton({
  className,
  endpoint = "/api/auth/logout",
  to = "/login",
  withIcon = false,
}: {
  className?: string;
  endpoint?: string;
  to?: string;
  withIcon?: boolean;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);

  async function logout() {
    setBusy(true);
    const res = await sendJson(endpoint);
    if (!res.ok) {
      // Maybe still signed in, and on a shared computer that has to be seen. An alert, because the
      // button also sits in the narrow top bar of a phone, with no room for a message.
      setBusy(false);
      return window.alert("Nu te-am putut deconecta. Contul poate fi încă deschis, încearcă din nou.");
    }
    router.push(to);
    router.refresh();
    try {
      // what was typed in this tab and not saved must not wait here for the next person
      sessionStorage.clear();
    } catch {
      // blocked storage: nothing was kept there
    }
  }

  return (
    <button
      type="button"
      onClick={logout}
      disabled={busy}
      className={className ?? "font-label-lg text-label-lg text-on-surface-variant hover:text-on-surface"}
    >
      {withIcon && <Icon node={LogOut} className="h-4 w-4" />}
      Ieși
    </button>
  );
}
