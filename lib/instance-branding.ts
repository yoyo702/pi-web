const DEFAULT_TITLE = "TianForge pi";

export function getInstanceBranding() {
  const label = (process.env.PI_WEB_INSTANCE_NAME ?? "").trim().slice(0, 24);
  if (!label) {
    return {
      title: DEFAULT_TITLE,
      shortName: "TianForge",
      appleTitle: DEFAULT_TITLE,
      iconSuffix: "",
    };
  }

  return {
    title: `${DEFAULT_TITLE} · ${label}`,
    shortName: `Pi ${label}`,
    appleTitle: `Pi ${label}`,
    iconSuffix: `?instance=${encodeURIComponent(label)}`,
  };
}

export function getInstanceBadge(): string {
  const label = (process.env.PI_WEB_INSTANCE_NAME ?? "").trim();
  return Array.from(label).filter((char) => /[\p{L}\p{N}]/u.test(char)).slice(0, 2).join("").toUpperCase();
}
