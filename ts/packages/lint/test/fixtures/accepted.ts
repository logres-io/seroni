export const sameLine = (): number => Date.now(); // seroni-lint-ignore injected-clock: the start-up banner

// seroni-lint-ignore injected-clock: the start-up banner
export const lineAbove = (): number => Date.now();

export const wrongRule = (): number => Date.now(); // seroni-lint-ignore secret-sink: not this one, want: injected-clock ignore
export const noReason = (): number => Date.now(); // seroni-lint-ignore injected-clock want: injected-clock ignore
export const nothing = 1; // seroni-lint-ignore injected-clock: nothing is here, want: ignore
