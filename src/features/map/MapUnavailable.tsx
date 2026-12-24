import { MapPinOff } from "lucide";
import Icon from "@/ui/Icon";

// Fills the place of a map the browser cannot draw. The rest of the page keeps working.
export default function MapUnavailable() {
  return (
    <div className="flex h-full w-full flex-col items-center justify-center gap-2 bg-surface-container-low px-5 text-center text-on-surface-variant">
      <Icon node={MapPinOff} className="h-6 w-6" />
      <p className="max-w-xs font-body-sm text-body-sm">
        Browserul tău nu poate afișa harta. Încearcă alt browser sau pornește accelerarea grafică.
      </p>
    </div>
  );
}
