import "server-only";
import { z } from "zod";
import { categories, serviceArea, statuses } from "@/features/reports/labels";

export const outsideArea = "Locația trebuie să fie în Republica Moldova.";
export const tooLong = "Descrierea poate avea cel mult 1000 de caractere.";

export const reportInput = z.object({
  category: z.enum(categories),
  // The browser sends every line break of a form as two characters (\r\n), the text box counts one.
  description: z
    .string()
    .transform((text) => text.replace(/\r\n/g, "\n"))
    .pipe(z.string().trim().max(1000, tooLong))
    .optional()
    .default(""),
  lat: z.coerce.number().min(serviceArea.south, outsideArea).max(serviceArea.north, outsideArea),
  lng: z.coerce.number().min(serviceArea.west, outsideArea).max(serviceArea.east, outsideArea),
});

export const nearbyInput = z.object({
  category: z.enum(categories),
  lat: z.coerce.number().min(-90).max(90),
  lng: z.coerce.number().min(-180).max(180),
});

// The note is a message for the citizens who reported it. A rejection has to say why.
export const statusInput = z
  .object({
    status: z.enum(statuses),
    note: z.string().trim().max(1000, "Mesajul poate avea cel mult 1000 de caractere.").optional().default(""),
    // the status the operator was looking at, and the form's own id for this save
    from: z.enum(statuses).optional(),
    saveId: z.string().uuid().toLowerCase().optional(),
  })
  .refine((v) => v.status !== "respins" || v.note !== "", {
    message: "Scrie motivul respingerii. Cetățeanul îl vede.",
    path: ["note"],
  });

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string) {
  return uuidPattern.test(value);
}
