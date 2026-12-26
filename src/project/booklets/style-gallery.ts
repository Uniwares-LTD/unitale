// App-owned style gallery (issue 257, local demo; contract open for senior review).
// Browser-safe pure data: a `gallery` turn part carries only the Manager's prompt,
// and the app offers these styles plus "let the art director choose". The answer
// is one id below or `galleryDirector`. Nothing sends `description` yet: it is the wording
// proposed for the Manager's package, which must map each id to a style (issue 257).
// Sample pictures are ready-made stand-ins in public/images/style-gallery/.
export const galleryDirector = "director";

/** Gallery copy follows the book's language, like the Manager's question it
 * answers, so a book never mixes languages; other languages fall back to English. */
export type GalleryLanguage = "en" | "ar";
export const galleryLanguage = (tag: string): GalleryLanguage =>
  tag.toLowerCase().startsWith("ar") ? "ar" : "en";
export const galleryDirectorCopy = {
  en: {
    label: "Let the art director choose",
    subline: "Picks a style that suits your story",
  },
  ar: { label: "دع المدير الفني يختار", subline: "يختار أسلوبًا يناسب قصتك" },
} as const;

export const styleGallery = [
  {
    id: "clay",
    label: { en: "Clay", ar: "صلصال" },
    description:
      "Soft handmade clay figures, rounded shapes, warm studio light.",
  },
  {
    id: "black-and-white",
    label: { en: "Black and white", ar: "أبيض وأسود" },
    description: "Black ink on white, clean outlines, grey shading only.",
  },
  {
    id: "watercolour",
    label: { en: "Watercolour", ar: "ألوان مائية" },
    description:
      "Loose watercolour washes, soft edges, light paper showing through.",
  },
  {
    id: "anime",
    label: { en: "Anime", ar: "أنمي" },
    description:
      "Anime look: clean line art, bright flat colours, expressive eyes.",
  },
  {
    id: "cyberpunk",
    label: { en: "Cyberpunk", ar: "سايبربانك" },
    description: "Night city mood, neon pink and cyan glow on deep purple.",
  },
  {
    id: "digital-cartoon",
    label: { en: "Digital cartoon", ar: "كرتون رقمي" },
    description:
      "Bold digital cartoon, thick outlines, cheerful saturated colours.",
  },
  {
    id: "graphic-novel",
    label: { en: "Graphic novel", ar: "رواية مصورة" },
    description:
      "Graphic novel panels, heavy inks, strong shadows, limited palette.",
  },
  {
    id: "gouache",
    label: { en: "Gouache painting", ar: "رسم بالغواش" },
    description:
      "Opaque gouache paint, matte layered colour, visible brush texture.",
  },
  {
    id: "manga",
    label: { en: "Manga", ar: "مانغا" },
    description: "Black and white manga, screentone dots, crisp ink lines.",
  },
] as const;

export type GalleryStyleId = (typeof styleGallery)[number]["id"];
/** Every answer a gallery accepts: the director first, then the styles. */
export const galleryChoiceIds: readonly string[] = [
  galleryDirector,
  ...styleGallery.map((style) => style.id),
];
export const galleryPicture = (id: GalleryStyleId) =>
  `/images/style-gallery/${id}.svg`;
