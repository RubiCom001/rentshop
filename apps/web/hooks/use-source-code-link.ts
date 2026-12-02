import { useTranslations } from "next-intl";

import { usePublicEnv } from "@/components/shared/public-env-provider";

export const useSourceCodeLink = () => {
  const t = useTranslations("common");
  const { NEXT_PUBLIC_SOURCE_CODE_URL } = usePublicEnv();

  return {
    href: NEXT_PUBLIC_SOURCE_CODE_URL ?? "https://github.com/Synapsr/Louez",
    label: t("sourceCode"),
  };
};
