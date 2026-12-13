"use client";

import { createContext, useContext, useLayoutEffect, useState, type ReactNode } from "react";
import type { Locale } from "@/src/core";
import zh from "./zh-CN.json";

const LanguageContext = createContext<{ locale: Locale; setLocale: (locale: Locale) => void }>({
	locale: "en", setLocale: () => {},
});

export function LanguageProvider({ initialLocale, children }: { initialLocale: Locale; children: ReactNode }) {
	const [locale, setLocale] = useState(initialLocale);
	useLayoutEffect(() => {
		document.documentElement.lang = locale;
	}, [locale]);
	return <LanguageContext.Provider value={{ locale, setLocale }}>{children}</LanguageContext.Provider>;
}

export function useLanguage() {
	return useContext(LanguageContext);
}

// Only application copy is translated. Session text, user labels, tool IDs
// and other arbitrary strings never pass through a page-wide substitution.
const english = (text: string) => text;
const chinese = (text: string) => Object.hasOwn(zh, text) ? zh[text as keyof typeof zh] : text;
export function useTranslations() {
	return useLanguage().locale === "zh-CN" ? chinese : english;
}
