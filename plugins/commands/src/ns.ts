// The app this repo builds (only this file differs in the Valenced edition)
declare const valenced: any

/** Mod name (shown in messages) */
export const MOD = 'Valenced'
/** Native method name prefix (valenced.plugins.list …) */
export const NS = 'valenced'
/** API global given to plugins (usable from /eval) */
export const api = () => valenced
export const API_NAME = 'valenced'
