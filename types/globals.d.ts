// Minimal types for the editor. The real API is passed in by Valenced at runtime as the `valenced` global
declare function plugin<T extends object>(options: T): T
declare module '@valenced/*'
declare module 'react-native'
