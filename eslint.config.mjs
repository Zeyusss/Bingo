import nx from "@nx/eslint-plugin";

export default [
    ...nx.configs["flat/base"],
    ...nx.configs["flat/typescript"],
    ...nx.configs["flat/javascript"],
    {
        ignores: [
            "**/dist",
            "**/out-tsc",
            "**/.next",
            // Nx and Nx Cloud download JS tooling here during CI
            "**/.nx",
            "**/coverage"
        ]
    },
    {
        files: [
            "**/*.ts",
            "**/*.tsx",
            "**/*.js",
            "**/*.jsx"
        ],
        rules: {
            // Warning, not error: about 170 imports cross project boundaries by
            // relative or "apps/..." path. Reworking them is separate work; the
            // CI step prints the count so it cannot grow unnoticed.
            "@nx/enforce-module-boundaries": [
                "warn",
                {
                    enforceBuildableLibDependency: true,
                    allow: [
                        "^.*/eslint(\\.base)?\\.config\\.[cm]?[jt]s$"
                    ],
                    depConstraints: [
                        {
                            sourceTag: "*",
                            onlyDependOnLibsWithTags: [
                                "*"
                            ]
                        }
                    ]
                }
            ]
        }
    },
    {
        files: [
            "**/*.ts",
            "**/*.tsx",
            "**/*.cts",
            "**/*.mts",
            "**/*.js",
            "**/*.jsx",
            "**/*.cjs",
            "**/*.mjs"
        ],
        // Override or add rules here
        rules: {}
    },
    {
        // Warnings, not errors: intentional no-op callbacks and empty catch blocks
        // are common here, and no-useless-assignment is new in ESLint 10 (a handful
        // of "let x = default; if/else assign" patterns). The lint step prints the
        // count per rule so the numbers are visible and cannot grow unnoticed.
        files: ["**/*.ts", "**/*.tsx", "**/*.js", "**/*.jsx", "**/*.mjs", "**/*.cjs"],
        rules: {
            "@typescript-eslint/no-empty-function": "warn",
            "no-empty": "warn",
            "no-useless-assignment": "warn"
        }
    },
    {
        // The usual conventions for "intentionally unused": a leading underscore
        // (arguments whose position matters, like Express's 4-argument error
        // handler) and the omit idiom `const { password, ...rest } = x`.
        files: ["**/*.ts", "**/*.tsx", "**/*.js", "**/*.jsx", "**/*.mjs", "**/*.cjs"],
        rules: {
            "@typescript-eslint/no-unused-vars": [
                "warn",
                {
                    argsIgnorePattern: "^_",
                    varsIgnorePattern: "^_",
                    caughtErrorsIgnorePattern: "^_",
                    ignoreRestSiblings: true
                }
            ]
        }
    },
    {
        // `var` inside `declare global` is how a global is declared in TypeScript;
        // `let` there would not create a property on globalThis.
        files: ["packages/libs/prisma/index.ts"],
        rules: {
            "@typescript-eslint/no-namespace": "off",
            "no-var": "off"
        }
    }
];
