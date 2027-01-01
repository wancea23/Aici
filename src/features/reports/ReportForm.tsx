"use client";

import dynamic from "next/dynamic";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { Camera, LocateFixed, Send } from "lucide";
import AltchaWidget from "@/ui/AltchaWidget";
import Icon from "@/ui/Icon";
import { errorText, noConnection } from "@/ui/api";
import { inputClass, linkClass, primaryButton, secondaryButton } from "@/ui/themed-styles";
import { categories, categoryLabels, statusLabels, type Category, type Status } from "@/features/reports/validation";
import { clearDraft, readDraft, saveDraft } from "@/features/reports/draft";
import { attemptFor, sendReport, type Attempt } from "@/features/reports/submit";
import { shrinkPhoto } from "@/features/photos/shrink-photo";
import { howMany } from "@/ui/format";
import type { Coords } from "@/features/map/LocationPicker";

// The map needs the browser, so it only renders on the client.
const LocationPicker = dynamic(() => import("@/features/map/LocationPicker"), {
  ssr: false,
  loading: () => <div className="h-full w-full animate-pulse bg-surface-container-low" />,
});

type NearbyReport = {
  id: string;
  description: string;
  status: string;
  created_at: string;
  // reports in its group, itself included
  count: number;
};

const PERMISSION_DENIED = 1;

// A phone network can hang without ever failing, so the check for similar reports has a limit. It is
// optional, the report just goes without it.
const CHECK_MS = 5_000;
// after this long the form says that it is still sending
const SLOW_MS = 20_000;

// One position request, rejected with the browser's error. maximumAge is how old, in milliseconds,
// a place the browser remembers may be.
function position(enableHighAccuracy: boolean, maximumAge: number) {
  return new Promise<Coords>((resolve, reject) =>
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude }),
      reject,
      { enableHighAccuracy, timeout: 10000, maximumAge }
    )
  );
}

// For a box that replaces the form after a tap on send. The page is still scrolled down to the
// button, so the box is brought into view, and the focus makes a screen reader say it.
const answerBox = {
  role: "status",
  tabIndex: -1,
  ref: (box: HTMLDivElement | null) => {
    box?.focus({ preventScroll: true });
    box?.scrollIntoView({ block: "nearest" });
  },
};

// account is the id of the signed-in citizen, null without an account.
export default function ReportForm({ account }: { account: string | null }) {
  const router = useRouter();
  const [photo, setPhoto] = useState<File | null>(null);
  // The smaller copy that gets uploaded. Started as soon as the photo is picked, so it is
  // usually ready by the time the person presses send, instead of being made only then.
  const shrunk = useRef<Promise<Blob> | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [photoError, setPhotoError] = useState<string | null>(null);
  const [coords, setCoords] = useState<Coords | null>(null);
  // set once the person moves the pin, so a late GPS answer doesn't move it back
  const [pickedByHand, setPickedByHand] = useState(false);
  const byHand = useRef(false);
  const [focus, setFocus] = useState(0);
  // no map in this browser, the phone's position is the only place we can send
  const [noMap, setNoMap] = useState(false);
  const [geoError, setGeoError] = useState<string | null>(null);
  const [locating, setLocating] = useState(false);
  const asking = useRef(0);
  // ends the running searches for the position, for when the person taps the map instead
  const stopLocating = useRef<(() => void)[]>([]);
  const [category, setCategory] = useState<Category>("groapa");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [slow, setSlow] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The session ran out, the person chooses between signing in again and sending without it.
  // "unsure": an earlier try got no answer, so the report may be in the account already.
  const [expired, setExpired] = useState<"unsent" | "unsure" | null>(null);
  const [doneId, setDoneId] = useState<string | null>(null);
  const [duplicates, setDuplicates] = useState<NearbyReport[] | null>(null);
  const [followedId, setFollowedId] = useState<string | null>(null);
  const [challenge, setChallenge] = useState(false);
  const [altcha, setAltcha] = useState<string | null>(null);
  // A solved puzzle works once, so the widget remounts after every attempt.
  const [widgetKey, setWidgetKey] = useState(0);
  // the draft of this tab was read, so it can be written from now on
  const [draftRead, setDraftRead] = useState(false);

  const pin = pickedByHand ? coords : null;
  const finished = doneId !== null || followedId !== null;

  const lastAttempt = useRef<Attempt | null>(null);
  function currentAttempt() {
    return (lastAttempt.current = attemptFor([photo, category, description, pin], lastAttempt.current));
  }

  useEffect(() => {
    const draft = readDraft(account);
    // The server can't see the draft, so it only goes in after the first render.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setDraftRead(true);
    if (!draft) return;
    setCategory(draft.category);
    setDescription(draft.description);
    if (draft.pin) {
      byHand.current = true;
      setPickedByHand(true);
      setCoords(draft.pin);
    }
    // only once, a later change of account keeps what is on the screen
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!draftRead) return;
    if (finished || (!description && !pin && category === "groapa")) clearDraft();
    else saveDraft({ category, description, pin }, account);
  }, [draftRead, finished, category, description, pin, account]);

  // The browser keeps a photo in memory for as long as its preview address exists.
  useEffect(() => {
    if (preview) return () => URL.revokeObjectURL(preview);
  }, [preview]);

  const onAltcha = useCallback((payload: string | null) => {
    setAltcha(payload);
    if (payload) setError(null);
  }, []);

  function onPhoto(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0] ?? null;
    const small = file ? shrinkPhoto(file) : null;
    setPhoto(file);
    setPhotoError(null);
    shrunk.current = small;
    setPreview(file ? URL.createObjectURL(file) : null);
    // Said now, not after everything else is filled in.
    small?.catch((err: Error) => {
      if (shrunk.current !== small) return; // another photo was picked meanwhile
      shrunk.current = null;
      setPhoto(null);
      setPreview(null);
      setPhotoError(err.message);
    });
    if (file) void locate();
  }

  // Resolves with the position, or null after saying why there is none. Some phones, iPhones
  // above all, only show the location prompt right after a tap, so the send button asks again.
  // fresh refuses a remembered place, for when nobody can see on the map that it is an old one.
  async function locate(fresh = false): Promise<Coords | null> {
    setGeoError(null);
    if (!navigator.geolocation) {
      setGeoError("Locația nu e disponibilă pe acest dispozitiv.");
      return null;
    }
    asking.current++;
    setLocating(true);
    try {
      // GPS first. Indoors it can time out, and then the rough position of the phone will do.
      const found = await Promise.race([
        position(true, 0).catch((err: GeolocationPositionError) => {
          if (err.code === PERMISSION_DENIED) throw err;
          return position(false, fresh ? 0 : 300000);
        }),
        // a prompt that never shows up would otherwise leave the form waiting forever
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("no answer")), 25000)),
        new Promise<never>((_, reject) => stopLocating.current.push(() => reject(new Error("picked by hand")))),
      ]);
      if (byHand.current) return null;
      setCoords(found);
      setFocus((n) => n + 1);
      return found;
    } catch (err) {
      const denied = (err as GeolocationPositionError).code === PERMISSION_DENIED;
      setGeoError(
        denied
          ? "Browserul nu are voie să citească locația. Permite-o din setările telefonului, apoi apasă din nou."
          : "Nu am putut citi locația. Dacă ai deschis linkul din Telegram sau Instagram, deschide-l în Safari sau Chrome."
      );
      if (byHand.current) setGeoError(null);
      return null;
    } finally {
      if (--asking.current === 0) setLocating(false);
    }
  }

  const pickOnMap = useCallback((at: Coords) => {
    byHand.current = true;
    setPickedByHand(true);
    setCoords(at);
    setGeoError(null);
    stopLocating.current.forEach((stop) => stop());
    stopLocating.current = [];
  }, []);

  function backToGps() {
    byHand.current = false;
    setPickedByHand(false);
    void locate();
  }

  async function createReport(at: Coords, report: Attempt, withoutAccount = false) {
    if (challenge && !altcha) {
      setError("Bifează verificarea de mai sus.");
      return;
    }
    setBusy(true);
    setError(null);
    setExpired(null);
    const slowTimer = setTimeout(() => setSlow(true), SLOW_MS);
    try {
      const body = new FormData();
      body.set("photo", await (shrunk.current ?? shrinkPhoto(photo!)), "photo.jpg");
      body.set("category", category);
      body.set("description", description);
      body.set("lat", String(at.lat));
      body.set("lng", String(at.lng));
      if (altcha) body.set("altcha", altcha);

      const { ok, status, data } = await sendReport(report, body, withoutAccount);
      if (data.expired) {
        setExpired(report.lost ? "unsure" : "unsent");
        router.refresh(); // the header still shows the account
        return;
      }
      if (!ok || typeof data.id !== "string") {
        if (status === 0) throw new Error(`${noConnection} Poza și textul au rămas aici.`);
        if (data.challenge) setChallenge(true);
        if (challenge || data.challenge) {
          setAltcha(null);
          setWidgetKey((k) => k + 1);
        }
        throw new Error(errorText(status, data));
      }
      setDuplicates(null);
      setChallenge(false);
      setAltcha(null);
      setWidgetKey((k) => k + 1);
      // Here too, not only in the effect above: the person may have left for the map while it was sent.
      clearDraft();
      setDoneId(data.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "A apărut o eroare.");
    } finally {
      clearTimeout(slowTimer);
      setSlow(false);
      setBusy(false);
    }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setExpired(null);
    if (!photo) return setError("Adaugă o poză.");
    if (challenge && !altcha) return setError("Bifează verificarea de mai sus.");
    // Taken now, together with the text of this moment. The steps below can take a while, and what is
    // changed meanwhile belongs to the next try.
    const report = currentAttempt();

    // Still no position: this tap asks again, and the report goes as soon as it comes.
    setBusy(true);
    // Without a map nobody sees or moves the place read with the photo, so it is read again now.
    // A pin set by hand, before the map stopped working, stays.
    const readAgain = noMap && !pickedByHand;
    const at = (readAgain ? null : coords) ?? (await locate(readAgain));
    if (!at) {
      setBusy(false);
      // The pin was just put on the map during the search. The first tap is often only near the
      // place, so the person can still move it and presses send when it is right.
      if (byHand.current) return;
      if (readAgain) setCoords(null);
      return setError(
        noMap
          ? "Fără locație nu putem trimite sesizarea. Încearcă din nou."
          : "Fără locație nu putem trimite sesizarea. Atinge harta unde e problema."
      );
    }

    // This same report was sent once already, with an answer that got lost or refused. The check was
    // done then, and now it could only find the person's own report.
    if (report.sent) return createReport(at, report);

    try {
      const params = new URLSearchParams({
        category,
        lat: String(at.lat),
        lng: String(at.lng),
      });
      const res = await fetch(`/api/reports/nearby?${params}`, { signal: AbortSignal.timeout(CHECK_MS) });
      const nearby = res.ok ? ((await res.json()) as NearbyReport[]) : [];
      if (nearby.length > 0) {
        setDuplicates(nearby);
        setBusy(false);
        return;
      }
    } catch {
      // If the check itself fails, don't block the user from reporting — fall through and create it.
    }
    await createReport(at, report);
  }

  function followExisting(id: string) {
    setDuplicates(null);
    setFollowedId(id);
  }

  function backToForm() {
    setDuplicates(null);
    setError(null);
    setExpired(null);
  }

  function reset() {
    setPhoto(null);
    setPhotoError(null);
    shrunk.current = null;
    setPreview(null);
    setCoords(null);
    byHand.current = false;
    setPickedByHand(false);
    setGeoError(null);
    setCategory("groapa");
    setDescription("");
    setError(null);
    setExpired(null);
    setDoneId(null);
    setDuplicates(null);
    setFollowedId(null);
    setChallenge(false);
    setAltcha(null);
    setWidgetKey((k) => k + 1);
  }

  const challengeBox = challenge ? (
    <div className="space-y-2">
      <AltchaWidget key={widgetKey} onPayload={onAltcha} />
      <p className="font-body-sm text-body-sm text-on-surface-variant">
        Pentru a trimite fără verificare de pe o rețea partajată,{" "}
        <Link href="/sign-in" className={linkClass}>
          conectează-te în cont
        </Link>
        .
      </p>
    </div>
  ) : null;

  const expiredBox = expired ? (
    <div role="alert" className="space-y-3 rounded-xl bg-amber-500/10 p-4">
      <p className="font-label-lg text-label-lg text-amber-700 dark:text-amber-400">
        {expired === "unsure"
          ? "Sesiunea a expirat. Nu știm dacă sesizarea a ajuns la noi."
          : "Sesiunea a expirat. Sesizarea nu a fost trimisă încă."}
      </p>
      <p className="font-body-sm text-body-sm text-on-surface-variant">
        {expired === "unsure" ? (
          <>
            Conectează-te în fila nouă, apoi întoarce-te aici și trimite din nou. Dacă a ajuns deja, rămâne una
            singură. Trimisă fără cont, ar putea apărea de două ori.
          </>
        ) : (
          <>
            Ca să o găsești în contul tău, conectează-te în fila nouă, apoi întoarce-te aici și trimite din nou. Poza și
            textul rămân aici.
          </>
        )}
      </p>
      <div className="flex flex-col gap-2 sm:flex-row sm:gap-3">
        <a href="/sign-in?next=/profile" target="_blank" className={`text-center text-sm sm:flex-1 ${secondaryButton}`}>
          Conectează-te
        </a>
        <button
          type="button"
          onClick={() => coords && createReport(coords, currentAttempt(), true)}
          disabled={busy}
          className={`text-sm sm:flex-1 ${secondaryButton}`}
        >
          Trimite fără cont
        </button>
      </div>
    </div>
  ) : null;

  // Always on the page, because a screen reader only reads what changes inside a status it knows.
  const slowNote = (
    <p role="status" className="text-center font-body-sm text-body-sm text-on-surface-variant">
      {slow && "Încă se trimite. Pe o rețea slabă poate dura până la 3 minute. Lasă pagina deschisă."}
    </p>
  );

  if (followedId) {
    return (
      <div {...answerBox} className="scroll-mt-20 rounded-xl bg-primary/10 p-5 text-center outline-none">
        <p className="font-label-lg text-label-lg text-primary">Bine, nu mai trimitem una nouă.</p>
        <p className="mt-1 font-body-sm text-body-sm text-on-surface-variant">
          Sesizarea existentă (cod {followedId.slice(0, 8)}) acoperă deja problema ta.
        </p>
        <button onClick={reset} className={`mt-4 text-sm ${linkClass}`}>
          Raportează altceva
        </button>
      </div>
    );
  }

  if (doneId) {
    return (
      <div {...answerBox} className="scroll-mt-20 rounded-xl bg-primary/10 p-5 text-center outline-none">
        <p className="font-label-lg text-label-lg text-primary">Sesizarea a fost trimisă.</p>
        <p className="mt-1 font-body-sm text-body-sm text-on-surface-variant">Cod: {doneId.slice(0, 8)}</p>
        <button onClick={reset} className={`mt-4 text-sm ${linkClass}`}>
          Raportează alta
        </button>
      </div>
    );
  }

  if (duplicates && duplicates.length > 0) {
    return (
      <div className="space-y-4">
        <div {...answerBox} className="scroll-mt-20 rounded-xl bg-amber-500/10 p-4 outline-none">
          <p className="font-label-lg text-label-lg text-amber-700 dark:text-amber-400">
            Am găsit {duplicates.length === 1 ? "o sesizare" : `${duplicates.length} sesizări`}{" "}
            asemănătoare în apropiere.
          </p>
          <p className="mt-1 font-body-sm text-body-sm text-amber-700 dark:text-amber-300">
            Poate cineva a raportat deja aceeași problemă.
          </p>
        </div>

        <ul className="space-y-2">
          {duplicates.map((d) => (
            <li key={d.id} className="overflow-hidden rounded-lg border border-outline-variant bg-surface-container-lowest">
              <img
                src={`/api/media/${d.id}`}
                alt=""
                className="h-64 w-full bg-surface-container-low object-cover"
              />
              <div className="p-3">
                <div className="flex items-center justify-between">
                  <span className="font-label-lg text-label-lg text-on-surface">
                    {statusLabels[d.status as Status] ?? d.status}
                    {d.count > 1 && (
                      <span className="font-normal text-on-surface-variant">, raportată de {howMany(d.count, "ori")}</span>
                    )}
                  </span>
                  <span className="font-body-sm text-body-sm text-outline">
                    {new Date(d.created_at).toLocaleDateString("ro-RO")}
                  </span>
                </div>
                {d.description && (
                  <p className="mt-1 break-words font-body-sm text-body-sm text-on-surface-variant">{d.description}</p>
                )}
              </div>
            </li>
          ))}
        </ul>

        {challengeBox}
        {expiredBox}

        {error && (
          <p role="alert" className="font-body-sm text-body-sm text-error">
            {error}
          </p>
        )}

        <div className="flex gap-3">
          <button
            type="button"
            onClick={() => followExisting(duplicates[0].id)}
            disabled={busy}
            className={`flex-1 text-sm ${primaryButton}`}
          >
            E aceeași problemă
          </button>
          <button
            type="button"
            onClick={() => coords && createReport(coords, currentAttempt())}
            disabled={busy}
            className={`flex-1 text-sm ${secondaryButton}`}
          >
            {busy ? "Se trimite..." : "Nu, e diferită"}
          </button>
        </div>
        <button type="button" onClick={backToForm} disabled={busy} className={`text-sm disabled:opacity-50 ${linkClass}`}>
          Înapoi la formular
        </button>
        {slowNote}
      </div>
    );
  }

  return (
    <form onSubmit={submit} className="space-y-5">
      <div>
        <label className="relative flex cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed border-outline-variant bg-surface-container-low p-6 text-center transition-colors hover:border-primary hover:bg-primary/5 has-[:focus-visible]:border-primary has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-primary/40">
          {preview ? (
            <img src={preview} alt="" className="max-h-56 rounded-lg object-contain" />
          ) : (
            <span className="flex flex-col items-center gap-2 font-body-sm text-body-sm text-on-surface-variant">
              <Icon node={Camera} className="h-6 w-6 text-outline" />
              Fă o poză sau alege una
            </span>
          )}
          {/* no capture attribute, so phones offer both the camera and the gallery. sr-only and not
              hidden, because a hidden input can't be reached with the keyboard */}
          <input
            type="file"
            accept="image/*"
            aria-label={photo ? "Schimbă poza" : "Fă o poză sau alege una"}
            className="sr-only"
            onChange={onPhoto}
          />
        </label>
        {photoError && (
          <p role="alert" className="mt-2 font-body-sm text-body-sm text-error">
            {photoError}
          </p>
        )}
        {photo ? (
          <div className="mt-3">
            <div className="isolate h-56 overflow-hidden rounded-xl border border-outline-variant">
              <LocationPicker value={coords} category={category} focus={focus} onPick={pickOnMap} onReady={(works) => setNoMap(!works)} />
            </div>
            <p className={`mt-2 font-body-sm text-body-sm ${geoError && !coords ? "text-error" : "text-on-surface-variant"}`}>
              {pickedByHand
                ? noMap
                  ? "Trimitem locul pe care l-ai ales pe hartă."
                  : "Ai pus pinul pe hartă. Trage-l sau atinge harta ca să-l muți."
                : coords
                  ? noMap
                    ? "Trimitem locul unde ești când apeși butonul. Fără hartă nu îl poți muta, așa că trimite de la fața locului."
                    : "Pinul e unde ești acum. Dacă poza e făcută în alt loc, mută-l acolo."
                  : locating
                    ? "Se caută locația..."
                    : geoError
                      ? noMap
                        ? geoError
                        : `${geoError} Sau atinge harta unde e problema.`
                      : noMap
                        ? "Avem nevoie de locația ta ca să trimitem sesizarea."
                        : "Atinge harta unde e problema."}
            </p>
            {pickedByHand && (
              <button
                type="button"
                onClick={backToGps}
                className={`mt-1 inline-flex items-center gap-1 text-xs ${linkClass}`}
              >
                <Icon node={LocateFixed} className="h-3.5 w-3.5" />
                Folosește locația mea
              </button>
            )}
            {!pickedByHand && !coords && !locating && (
              <button type="button" onClick={() => void locate()} className={`mt-1 text-xs ${linkClass}`}>
                Încearcă din nou
              </button>
            )}
          </div>
        ) : (
          <p className="mt-2 font-body-sm text-body-sm text-outline">
            {noMap ? "După poză citim locația telefonului." : "După poză alegi locația pe hartă."}
          </p>
        )}
      </div>

      <div>
        <p id="category" className="mb-2 font-label-lg text-label-lg text-on-surface">
          Categorie
        </p>
        <div role="group" aria-labelledby="category" className="flex flex-wrap gap-2">
          {categories.map((c) => (
            <button
              type="button"
              key={c}
              onClick={() => setCategory(c)}
              aria-pressed={category === c}
              className={
                "rounded-full border px-3 py-1.5 font-label-lg text-label-lg transition-colors " +
                (category === c
                  ? "border-primary bg-primary text-on-primary"
                  : "border-outline-variant bg-surface-container-lowest text-on-surface hover:border-outline hover:bg-surface-container-low")
              }
            >
              {categoryLabels[c]}
            </button>
          ))}
        </div>
      </div>

      <div>
        <label htmlFor="description" className="mb-1.5 block font-label-lg text-label-lg text-on-surface">
          Descriere
        </label>
        <textarea
          id="description"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          rows={3}
          maxLength={1000}
          placeholder="Ce ai observat?"
          className={`${inputClass} min-h-24 py-3`}
        />
      </div>

      {challengeBox}
      {expiredBox}

      {error && (
        <p role="alert" className="font-body-sm text-body-sm text-error">
          {error}
        </p>
      )}

      <button
        type="submit"
        disabled={busy}
        className={`flex items-center justify-center gap-2 ${primaryButton}`}
      >
        {!busy && <Icon node={Send} className="h-4 w-4" />}
        {busy ? (locating ? "Se caută locația..." : "Se trimite...") : "Trimite sesizarea"}
      </button>
      {slowNote}
    </form>
  );
}
