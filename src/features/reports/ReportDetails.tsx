"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { CalendarClock, Check, Copy, ExternalLink, Fingerprint, Info, MapPin } from "lucide";
import Icon from "@/ui/Icon";
import type { Report } from "@/features/reports/queries";
import { formatCoords, googleMapsUrl, openStreetMapUrl } from "@/features/reports/location";
import ReportTimeline from "@/features/reports/ReportTimeline";
import { inputClass, labelClass, primaryButton } from "@/ui/themed-styles";
import { statusLabels, statuses } from "@/features/reports/validation";
import { reportCode } from "@/features/reports/board";
import { answerDeadline, deadlineText } from "@/features/reports/deadline";
import { dropSaved, emptyAnswer, keepUnsaved, readUnsaved, type UnsavedAnswer } from "@/features/reports/unsaved-answer";
import { formatDate, formatDay, howMany } from "@/ui/format";

// inputClass has a fixed height, a textarea needs its own
const textareaClass =
  "w-full resize-y rounded-lg border-none bg-surface-container-low px-space-md py-2.5 text-body-md text-on-surface " +
  "placeholder:text-outline outline-none transition-all focus:bg-surface-container-lowest focus:ring-4 focus:ring-primary/10";

// conflict: a colleague changed the status first. lost: it failed after the form was already closed.
export type SaveStep = "sending" | "saved" | "conflict" | "lost";

type FormProps = {
  report: Report;
  // whose unsaved text this is
  staffId: string;
  // status: what the server's reply says the report has now
  onSave: (report: Report, step: SaveStep, status?: string) => void;
};

// Opens under the picked card in the panel: the whole text, photo, deadline, exact location, history
// and answer form.
export default function ReportDetails(props: FormProps) {
  const { report } = props;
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
      <StatusForm {...props} />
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

const MAX_NOTE = 1000;
const SAVE_TIMEOUT_MS = 20_000;

function StatusForm({ report, staffId, onSave }: FormProps) {
  const form = useRef<HTMLFormElement>(null);
  // the details only open after a click, so this never runs on the server
  const [typed, setTyped] = useState(() => readUnsaved(staffId, report.id));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ text: string; signIn?: string } | null>(null);

  // Already in the history: its answer got lost, or the card was closed and opened again while it was saved.
  const draft = report.events.some((e) => e.id === typed.saveId) ? emptyAnswer : typed;
  // A status picked before a colleague changed the report doesn't count any more, the text does.
  const status = draft.picked?.seen === report.status ? draft.picked.status : report.status;
  const length = draft.note.trim().length;
  const tooLong = length > MAX_NOTE;
  const nothingNew = status === report.status && length === 0;
  const needsReason = status === "respins" && length === 0;

  function change(next: UnsavedAnswer) {
    setTyped(next);
    keepUnsaved(staffId, report.id, next);
  }

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy || nothingNew || needsReason || tooLong) return;
    setBusy(true);
    setError(null);
    onSave(report, "sending");
    // The same text sent again keeps its id, a changed one gets a new id (see the fields below).
    const sent = { ...draft, saveId: draft.saveId ?? crypto.randomUUID() };
    change(sent);
    const res = await fetch(`/api/reports/${report.id}/status`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status, note: sent.note, from: report.status, saveId: sent.saveId }),
      signal: AbortSignal.timeout(SAVE_TIMEOUT_MS),
    }).catch(() => null);
    const data = await res?.json().catch(() => null);
    setBusy(false);

    if (res?.ok) {
      setTyped(emptyAnswer);
      dropSaved(staffId, report.id, sent.saveId);
      onSave(report, "saved", status);
      return;
    }
    // another card was opened meanwhile, so nobody would see the error here
    if (!form.current) onSave(report, "lost");
    if (res?.status === 401) {
      setError({
        text: "Sesiunea a expirat și nu s-a salvat nimic. Textul rămâne păstrat în acest tab.",
        signIn: `/login?next=${encodeURIComponent(`${location.pathname}${location.search}#r-${report.id}`)}`,
      });
      return;
    }
    if (res?.status === 409) onSave(report, "conflict", data?.status);
    setError({
      text: data?.error ?? "Nu am primit răspuns de la server. Încearcă din nou, mesajul nu se trimite de două ori.",
    });
  }

  return (
    <form ref={form} onSubmit={onSubmit} className="space-y-3 border-t border-outline-variant/60 pt-4">
      <div>
        <label htmlFor={`status-${report.id}`} className={labelClass}>
          Status
        </label>
        <select
          id={`status-${report.id}`}
          value={status}
          disabled={busy}
          onChange={(e) => change({ note: draft.note, picked: { status: e.target.value, seen: report.status } })}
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
          value={draft.note}
          readOnly={busy}
          onChange={(e) => change({ note: e.target.value, picked: draft.picked })}
          rows={3}
          aria-invalid={tooLong}
          aria-describedby={`count-${report.id}`}
          placeholder={status === "respins" ? "Motivul respingerii" : "Ce se întâmplă cu sesizarea"}
          className={textareaClass}
        />
        <p
          id={`count-${report.id}`}
          className={`text-right font-label-md text-label-md ${tooLong ? "text-error" : "text-on-surface-variant"}`}
        >
          {tooLong && `Prea lung cu ${howMany(length - MAX_NOTE, "caractere")}: `}
          {length} / {MAX_NOTE}
        </p>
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
          {error.text}
          {error.signIn && (
            <>
              {" "}
              <Link href={error.signIn} className="font-semibold underline">
                Autentifică-te din nou
              </Link>
            </>
          )}
        </p>
      )}
      <button type="submit" disabled={busy || nothingNew || needsReason || tooLong} className={primaryButton}>
        {busy ? "Se salvează..." : "Salvează"}
      </button>
    </form>
  );
}
