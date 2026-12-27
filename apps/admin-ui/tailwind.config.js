// const { createGlobPatternsForDependencies } = require('@nx/next/tailwind');

// The above utility import will not work if you are using Next.js' --turbo.
// Instead you will have to manually add the dependent paths to be included.
// For example
// ../libs/buttons/**/*.{ts,tsx,js,jsx,html}',                 <--- Adding a shared lib
// !../libs/buttons/**/*.{stories,spec}.{ts,tsx,js,jsx,html}', <--- Skip adding spec/stories files from shared lib

// If you are **not** using `--turbo` you can uncomment both lines 1 & 19.
// A discussion of the issue can be found: https://github.com/nrwl/nx/issues/26510

/** @type {import('tailwindcss').Config} */
module.exports = {
  content: [
    './{src,pages,components,app}/**/*.{ts,tsx,js,jsx,html}',
    "../admin-ui/src/**/*.{js,ts,tsx,jsx}",
    "../../packages/ui/components/**/*.{js,ts,tsx,jsx}",
    // The package's own files, not only its components/ directory: table.tsx, button.tsx and
    // input.tsx live at the root of packages/ui, and until row 3829 no class written in them was
    // generated for this app. The scrollbar rules the shared table now carries are the first ones
    // that had to exist in the CSS rather than only in the markup.
    "../../packages/ui/**/*.{js,ts,tsx,jsx}",
    '!./{src,pages,components,app}/**/*.{stories,spec}.{ts,tsx,js,jsx,html}',
//     ...createGlobPatternsForDependencies(__dirname)
  ],
  theme: {
    extend: {
      colors: {
        // A rule that separates two blocks, named for the job rather than for the grey. Its value
        // and its measurements live in src/styles/root.css with the rest of the tokens, and the
        // case in tests/unit/case-panel-divider-token.spec.ts re-measures it against the panel it
        // is drawn on, so a surface that changes colour cannot leave the rule under 3:1 quietly.
        'divider-on-dark': 'var(--divider-on-dark)',
      },
      fontFamily:{
        Poppins : ["var(--font-poppins)"]
      },
    },
  },
  plugins: [require("@tailwindcss/typography")],
};
