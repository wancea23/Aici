"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { CalendarClock, Check, Copy, ExternalLink, Fingerprint, Info, MapPin } from "lucide";
import Icon from "@/ui/Icon";
import type { Report } from "@/features/reports/queries";
import { formatCoords, googleMapsUrl, openStreetMapUrl } from "@/features/reports/location";
import ReportTimeline from "@/features/reports/ReportTimeline";
import { inputClass, labelClass, primaryButton } from "@/ui/themed-styles";
import { statusLabels, statuses } from "@/features/reports/validation";
import { reportCode } from "@/features/reports/board";
import { answerDeadline, deadlineText } from "@/features/reports/deadline";
import { formatDate, formatDay } from "@/ui/format";

// inputClass has a fixed height, a textarea needs its own
const textareaClass =
  "w-full resize-y rounded-lg border-none bg-surface-container-low px-space-md py-2.5 text-body-md text-on-surface " +
  "placeholder:text-outline outline-none transition-all focus:bg-surface-container-lowest focus:ring-4 focus:ring-primary/10";

// Opens under the picked card in the panel: the whole text, photo, deadline, exact location, history
// and answer form.
export default function ReportDetails({ report }: { report: Report }) {
  const deadline = answerDeadline(report.created_at, report.status);
  const late = deadline !== null && deadline.daysLeft < 0;

  return (
    <div className="mt-2 space-y-4 rounded-xl border border-outline-variant/60 bg-surface-container-lowest p-4 shadow-sm">
      {deadline && (
        <div
          suppressHydrationWarning
          className={`flex items-center gap-3 rounded-lg px-3 py-2.5 ${late ? "bg-error-container text-on-error-container" : "bg-surface-container-low text-on-surface"}`}
        >
          <Icon node={CalendarClock} className="h-5 w-5 shrink-0" />
          <div className="flex flex-1 flex-wrap items-baseline justify-between gap-x-3 font-body-sm text-body-sm">
            <span>
              Termen de răspuns <span className="font-semibold">{formatDay(deadline.due)}</span>
            </span>
            <span className="font-semibold">{deadlineText(deadline.daysLeft)}</span>
          </div>
        </div>
      )}
      <div>
        <div className="mb-1 flex items-baseline justify-between gap-3">
          <p className="font-label-md text-label-md uppercase tracking-wider text-on-surface-variant">Descriere</p>
          <p className="font-mono text-xs text-on-surface-variant">
            Cod <span className="select-all">{reportCode(report.id)}</span>
          </p>
        </div>
        {report.damaged?.description ? (
          <p className="font-body-sm text-body-sm text-error">Textul nu poate fi citit, datele lui sunt deteriorate.</p>
        ) : (
          <p className="whitespace-pre-line break-words font-body-md text-body-md text-on-surface">
            {report.description || "Fără descriere."}
          </p>
        )}
      </div>
      {report.photo && <Photo id={report.id} photo={report.photo} />}
      <ExactLocation
        lat={report.lat}
        lng={report.lng}
        exact={report.exactLocation !== false}
        damaged={report.damaged?.location === true}
      />
      <div>
        <p className="mb-2 font-label-md text-label-md uppercase tracking-wider text-on-surface-variant">Istoric</p>
        <ReportTimeline createdAt={report.created_at} events={report.events} audience="staff" />
      </div>
      {/* a fresh form once the saved change comes back from the server */}
      <StatusForm key={`${report.status}:${report.events.length}`} report={report} />
    </div>
  );
}

// Staff-only exact coordinates decrypted from reports.location, with one-click copy and map links.
function ExactLocation({ lat, lng, exact, damaged }: { lat: number; lng: number; exact: boolean; damaged: boolean }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const coords = formatCoords(lat, lng);

  useEffect(() => {
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);

  async function copy() {
    try {
      await navigator.clipboard.writeText(coords);
      setCopied(true);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard API may be unavailable on non-HTTPS origins; coordinates remain selectable.
    }
  }

  return (
    <div className="flex items-start gap-3 rounded-lg bg-surface-container-low px-3 py-2.5 font-body-sm text-body-sm text-on-surface">
      <Icon node={MapPin} className="mt-0.5 h-5 w-5 shrink-0" />
      <div className="min-w-0 flex-1">
        <p className="font-medium">
          {exact ? "Locație exactă" : damaged ? "Locație aproximativă, cam 100 m" : "Locație aproximativă (sesizare veche)"}
        </p>
        {damaged && <p className="mt-0.5 text-error">Locația exactă nu poate fi citită, datele ei sunt deteriorate.</p>}
        <p className="mt-0.5 select-all font-mono text-xs text-on-surface-variant">{coords}</p>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={copy}
            className="inline-flex items-center gap-1.5 rounded-md border border-outline-variant/60 bg-surface-container-lowest px-2.5 py-1 text-xs font-medium text-on-surface transition-colors hover:border-outline hover:bg-surface-container focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
          >
            <Icon node={copied ? Check : Copy} className="h-3.5 w-3.5" />
            {copied ? "Copiat" : "Copiază"}
          </button>
          <a
            href={googleMapsUrl(lat, lng)}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 rounded-md border border-outline-variant/60 bg-surface-container-lowest px-2.5 py-1 text-xs font-medium text-primary transition-colors hover:border-primary/40 hover:bg-surface-container focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
          >
            <Icon node={ExternalLink} className="h-3.5 w-3.5" />
            Google Maps
          </a>
          <a
            href={openStreetMapUrl(lat, lng)}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 rounded-md border border-outline-variant/60 bg-surface-container-lowest px-2.5 py-1 text-xs font-medium text-primary transition-colors hover:border-primary/40 hover:bg-surface-container focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
          >
            <Icon node={ExternalLink} className="h-3.5 w-3.5" />
            OpenStreetMap
          </a>
        </div>
      </div>
    </div>
  );
}

// The photo, opened in full by a click, with when it reached the server and its fingerprint, to quote
// if the photo is ever disputed.
function Photo({ id, photo }: { id: string; photo: NonNullable<Report["photo"]> }) {
  const [failed, setFailed] = useState(false);
  return (
    <div className="overflow-hidden rounded-lg bg-surface-container-low font-body-sm text-body-sm text-on-surface">
      {failed ? (
        <p className="px-3 pt-2.5 text-error">Poza nu poate fi afișată.</p>
      ) : (
        <a
          href={`/api/media/${id}`}
          target="_blank"
          rel="noopener"
          title="Deschide poza mare"
          className="block focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary"
        >
          <img
            src={`/api/media/${id}`}
            alt="Poza sesizării, deschide mare"
            onError={() => setFailed(true)}
            className="max-h-60 w-full object-contain"
          />
        </a>
      )}
      <div className="flex items-start gap-3 px-3 py-2.5">
        <Icon node={Fingerprint} className="mt-0.5 h-5 w-5 shrink-0" />
        <div className="min-w-0">
          <p suppressHydrationWarning>
            Poza primită de server <span className="font-semibold">{formatDate(photo.receivedAt)}</span>
          </p>
          {photo.sha256 ? (
            <p className="mt-0.5 break-all font-mono text-xs text-on-surface-variant">SHA-256 {photo.sha256}</p>
          ) : (
            <p className="mt-0.5 text-xs text-on-surface-variant">Poză mai veche, fără amprentă SHA-256.</p>
          )}
        </div>
      </div>
    </div>
  );
}

// Days left to answer, on the card itself. Nothing once the report is closed.
export function DeadlinePill({ createdAt, status }: { createdAt: string; status: string }) {
  const deadline = answerDeadline(createdAt, status);
  if (!deadline) return null;
  const tone =
    deadline.daysLeft < 0
      ? "bg-error-container text-on-error-container"
      : deadline.daysLeft <= 5
        ? "bg-amber-500/15 text-amber-800 dark:text-amber-300"
        : "bg-surface-container text-on-surface-variant";
  return (
    <span suppressHydrationWarning className={`rounded-full px-2 py-0.5 text-xs font-medium ${tone}`}>
      {deadlineText(deadline.daysLeft)}
    </span>
  );
}

function StatusForm({ report }: { report: Report }) {
  const router = useRouter();
  const [status, setStatus] = useState(report.status);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const nothingNew = status === report.status && note.trim() === "";
  const needsReason = status === "respins" && note.trim() === "";

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (nothingNew || needsReason) return;
    setBusy(true);
    setError("");
    const res = await fetch(`/api/reports/${report.id}/status`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status, note, from: report.status }),
    }).catch(() => null);

    if (res?.status === 401) {
      router.push("/login?next=/dashboard");
      return;
    }
    if (!res?.ok) {
      const data = await res?.json().catch(() => null);
      setError(data?.error ?? "Nu s-a putut salva. Încearcă din nou.");
      setBusy(false);
      return;
    }
    setNote("");
    setBusy(false);
    router.refresh();
  }

  return (
    <form onSubmit={onSubmit} className="space-y-3 border-t border-outline-variant/60 pt-4">
      <div>
        <label htmlFor={`status-${report.id}`} className={labelClass}>
          Status
        </label>
        <select
          id={`status-${report.id}`}
          value={status}
          onChange={(e) => setStatus(e.target.value)}
          className={inputClass}
        >
          {statuses.map((s) => (
            <option key={s} value={s}>
              {statusLabels[s]}
            </option>
          ))}
        </select>
      </div>
      <div>
        <div className="flex items-baseline justify-between">
          <label htmlFor={`note-${report.id}`} className={labelClass}>
            Mesaj pentru cetățean
          </label>
          <span className="font-label-md text-label-md text-on-surface-variant">
            {status === "respins" ? "Obligatoriu" : "Opțional"}
          </span>
        </div>
        <textarea
          id={`note-${report.id}`}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          rows={3}
          maxLength={1000}
          placeholder={status === "respins" ? "Motivul respingerii" : "Ce se întâmplă cu sesizarea"}
          className={textareaClass}
        />
        <p
          className={`mt-1.5 flex gap-1.5 font-body-sm text-body-sm ${needsReason ? "text-amber-800 dark:text-amber-300" : "text-on-surface-variant"}`}
        >
          <Icon node={Info} className="mt-0.5 h-4 w-4 shrink-0" />
          {needsReason
            ? "La respingere scrie motivul. Cetățeanul îl vede."
            : "Cetățenii care au raportat din cont primesc un email și citesc mesajul în cont."}
        </p>
      </div>
      {error && (
        <p role="alert" className="font-body-sm text-body-sm text-error">
          {error}
        </p>
      )}
      <button type="submit" disabled={busy || nothingNew || needsReason} className={primaryButton}>
        {busy ? "Se salvează..." : "Salvează"}
      </button>
    </form>
  );
}
