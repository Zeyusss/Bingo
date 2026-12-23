/** @type {import('tailwindcss').Config} */
module.exports = {
  content: [
    './src/**/*.{ts,tsx,js,jsx,html}',
    './app/**/*.{ts,tsx,js,jsx,html}',
    './pages/**/*.{ts,tsx,js,jsx,html}',
    './components/**/*.{ts,tsx,js,jsx,html}',
    '../seller-ui/src/**/*.{ts,tsx,js,jsx,html}',
    '../../packages/ui/components/**/*.{ts,tsx,js,jsx,html}',
    // The package's own files too: table.tsx, button.tsx and input.tsx sit at the root of
    // packages/ui, and until row 3829 nothing written in them reached this app's CSS.
    '../../packages/ui/**/*.{ts,tsx,js,jsx,html}',
    '!./src/**/*.{stories,spec}.{ts,tsx,js,jsx,html}',
    '!./app/**/*.{stories,spec}.{ts,tsx,js,jsx,html}',
    '!./pages/**/*.{stories,spec}.{ts,tsx,js,jsx,html}',
    '!./components/**/*.{stories,spec}.{ts,tsx,js,jsx,html}',
    // ...createGlobPatternsForDependencies(__dirname)
  ],
  theme: {
    extend: {
      fontFamily:{
        Poppins : ["var(--font-poppins)"]
      }
    },
  },
  plugins: [require("@tailwindcss/typography")],
};
