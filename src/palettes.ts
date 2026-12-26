// The window, reader and swatches all use the same color definitions.
// Only a palette ID is persisted. A restored library cannot inject CSS.
export const palettes = {
  sage: "Sage",
  graphite: "Graphite",
  ocean: "Ocean",
  sepia: "Sepia",
  plum: "Plum",
} as const;
type Palette = keyof typeof palettes;
type Mode = "light" | "dark";
type Colors = Record<
  | "bg"
  | "sidebar"
  | "list"
  | "surface"
  | "text"
  | "muted"
  | "secondary"
  | "line"
  | "accent"
  | "accent-deep"
  | "accent-soft"
  | "hover"
  | "selected",
  string
>;

export function paletteId(value?: string): Palette {
  return value && Object.hasOwn(palettes, value) ? value as Palette : "sage";
}

const colors: Record<Palette, Record<Mode, Colors>> = {
  sage: {
    light: {
      bg: "#fdfcf9",
      sidebar: "#eff1e9",
      list: "#f8f9f4",
      surface: "#fffefa",
      text: "#343d34",
      muted: "#6b7465",
      secondary: "#586352",
      line: "#e1e5da",
      accent: "#506d40",
      "accent-deep": "#405b34",
      "accent-soft": "#dce8d3",
      hover: "#eaeee2",
      selected: "#e6eedc",
    },
    dark: {
      bg: "#1d201e",
      sidebar: "#222922",
      list: "#202620",
      surface: "#2b322b",
      text: "#dce2d8",
      muted: "#9aa598",
      secondary: "#b1bcae",
      line: "#384137",
      accent: "#a3c49a",
      "accent-deep": "#bad4af",
      "accent-soft": "#354630",
      hover: "#303b2c",
      selected: "#34422e",
    },
  },
  graphite: {
    light: {
      bg: "#ffffff",
      sidebar: "#eeeef0",
      list: "#f8f8f9",
      surface: "#ffffff",
      text: "#242529",
      muted: "#6a6b71",
      secondary: "#525359",
      line: "#e0e0e4",
      accent: "#424449",
      "accent-deep": "#1e2025",
      "accent-soft": "#d8d9de",
      hover: "#e9e9ed",
      selected: "#e1e2e7",
    },
    dark: {
      bg: "#101011",
      sidebar: "#19191b",
      list: "#151517",
      surface: "#212124",
      text: "#e7e7e9",
      muted: "#99999f",
      secondary: "#bcbcc1",
      line: "#303035",
      accent: "#d2d3d8",
      "accent-deep": "#fafafa",
      "accent-soft": "#38393f",
      hover: "#29292d",
      selected: "#323338",
    },
  },
  ocean: {
    light: {
      bg: "#f8fcff",
      sidebar: "#e3eef7",
      list: "#eff6fc",
      surface: "#ffffff",
      text: "#203950",
      muted: "#586f84",
      secondary: "#405d74",
      line: "#d3e1ed",
      accent: "#196696",
      "accent-deep": "#114d79",
      "accent-soft": "#c9e3f5",
      hover: "#deedf8",
      selected: "#d5e9f8",
    },
    dark: {
      bg: "#101c29",
      sidebar: "#15273a",
      list: "#122233",
      surface: "#1c3146",
      text: "#d9e7f4",
      muted: "#93acc2",
      secondary: "#abc2d7",
      line: "#2b4258",
      accent: "#80c6fa",
      "accent-deep": "#b3dfff",
      "accent-soft": "#214766",
      hover: "#1f354b",
      selected: "#203f5b",
    },
  },
  sepia: {
    light: {
      bg: "#fcf4e4",
      sidebar: "#eee0c8",
      list: "#f6ead6",
      surface: "#fff8ec",
      text: "#49372c",
      muted: "#80664e",
      secondary: "#684e39",
      line: "#e0cfb5",
      accent: "#934d24",
      "accent-deep": "#703717",
      "accent-soft": "#eacbac",
      hover: "#f1dfc6",
      selected: "#efd8b9",
    },
    dark: {
      bg: "#231c17",
      sidebar: "#30251d",
      list: "#2a211b",
      surface: "#382b22",
      text: "#eedfca",
      muted: "#b9a28a",
      secondary: "#ceb79e",
      line: "#4b3a2e",
      accent: "#edb579",
      "accent-deep": "#ffdaa7",
      "accent-soft": "#573b26",
      hover: "#413125",
      selected: "#4c3626",
    },
  },
  plum: {
    light: {
      bg: "#fffbff",
      sidebar: "#f0e7f3",
      list: "#f8f2fa",
      surface: "#fffdff",
      text: "#402e47",
      muted: "#786480",
      secondary: "#634d6d",
      line: "#e5d9e9",
      accent: "#854a8c",
      "accent-deep": "#673376",
      "accent-soft": "#e6d1ec",
      hover: "#efe2f2",
      selected: "#eddcf3",
    },
    dark: {
      bg: "#211923",
      sidebar: "#2d2131",
      list: "#261d2a",
      surface: "#38293d",
      text: "#ebdfef",
      muted: "#b69fbd",
      secondary: "#cdb7d4",
      line: "#49354f",
      accent: "#dfa6e8",
      "accent-deep": "#f0cdf7",
      "accent-soft": "#58375f",
      hover: "#402c45",
      selected: "#4a3151",
    },
  },
};

export function paintPalette(element: HTMLElement, palette: Palette, mode: Mode): void {
  if (element.dataset.palette === palette && element.dataset.theme === mode) return;
  element.dataset.palette = palette;
  element.dataset.theme = mode;
  element.style.colorScheme = mode;
  for (const [key, value] of Object.entries(colors[palette][mode])) {
    element.style.setProperty(`--${key}`, value);
  }
}
