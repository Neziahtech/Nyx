import type { Config } from "tailwindcss";

/**
 * Nyx design tokens. The whole palette lives here; components must use
 * these tokens (blush-*, ink, dim, success, danger, and their dark-* variants)
 * and never hardcode hex.
 */
const config: Config = {
  darkMode: "class",
  content: ["./app/**/*.{ts,tsx}", "./components/**/*.{ts,tsx}", "./lib/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        // Rose-pink brand scale: light base (50..700) and warm dark surfaces (800..950).
        blush: {
          50: "#FFFBFB", // light page background
          100: "#FBE9EC", // light highlights, badges, selected rows
          200: "#F5E1E4", // light subtle card borders
          300: "#EFC7CD", // light dividers; dark accent text/links
          400: "#E28B97", // light accents; dark wordmark
          500: "#D9606F", // primary accent (buttons, active tabs, links)
          600: "#C24B5B", // light hover; dark primary button (4.72:1 with white)
          700: "#A63B49", // dark primary button hover (6.28:1 with white)
          800: "#38282D", // dark borders, badges, active tabs, secondary surfaces
          900: "#21181B", // dark card and header surface
          950: "#161012", // dark page background
        },
        // Text
        ink: {
          DEFAULT: "#2B1F21", // light headings and body
          dark: "#F7EEF0", // dark headings and body (15.23:1 on blush-900)
        },
        dim: {
          DEFAULT: "#7A6568", // light secondary text
          dark: "#C9B5B9", // dark secondary text (8.91:1 on blush-900)
        },
        // Semantic states, chosen to stay readable next to the brand red.
        success: {
          DEFAULT: "#3E8E63",
          dark: "#5EC98B", // 8.42:1 on blush-900
        },
        danger: {
          DEFAULT: "#B3261E",
          dark: "#F88379", // 7.03:1 on blush-900
        },
      },
      fontFamily: {
        sans: ["var(--font-inter)", "ui-sans-serif", "system-ui", "sans-serif"],
      },
      borderRadius: {
        xl: "0.75rem",
      },
      boxShadow: {
        card: "0 1px 2px 0 rgb(43 31 33 / 0.04)",
      },
    },
  },
  plugins: [],
};

export default config;
