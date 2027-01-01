import { refusedType } from "./forward.js";
import type { ProviderName } from "./types.js";

/**
 * The attachment file extensions Resend refuses on send, in the order Resend
 * lists them: https://resend.com/docs/knowledge-base/what-attachment-types-are-not-supported
 * (checked 2026-12-12; 89 entries). Resend rejects the whole message when one
 * attachment has one of these extensions.
 */
const RESEND = [
  ".adp",
  ".app",
  ".asp",
  ".bas",
  ".bat",
  ".cer",
  ".chm",
  ".cmd",
  ".com",
  ".cpl",
  ".crt",
  ".csh",
  ".der",
  ".exe",
  ".fxp",
  ".gadget",
  ".hlp",
  ".hta",
  ".inf",
  ".ins",
  ".isp",
  ".its",
  ".js",
  ".jse",
  ".ksh",
  ".lib",
  ".lnk",
  ".mad",
  ".maf",
  ".mag",
  ".mam",
  ".maq",
  ".mar",
  ".mas",
  ".mat",
  ".mau",
  ".mav",
  ".maw",
  ".mda",
  ".mdb",
  ".mde",
  ".mdt",
  ".mdw",
  ".mdz",
  ".msc",
  ".msh",
  ".msh1",
  ".msh2",
  ".mshxml",
  ".msh1xml",
  ".msh2xml",
  ".msi",
  ".msp",
  ".mst",
  ".ops",
  ".pcd",
  ".pif",
  ".plg",
  ".prf",
  ".prg",
  ".reg",
  ".scf",
  ".scr",
  ".sct",
  ".shb",
  ".shs",
  ".sys",
  ".ps1",
  ".ps1xml",
  ".ps2",
  ".ps2xml",
  ".psc1",
  ".psc2",
  ".tmp",
  ".url",
  ".vb",
  ".vbe",
  ".vbs",
  ".vps",
  ".vsmacros",
  ".vss",
  ".vst",
  ".vsw",
  ".vxd",
  ".ws",
  ".wsc",
  ".wsf",
  ".wsh",
  ".xnk",
];

/**
 * The attachment file extensions each provider refuses, lower-case and with the
 * dot. SES's ("SES unsupported attachment types") are Resend's after `.ade`, in
 * the order AWS lists them:
 * https://docs.aws.amazon.com/ses/latest/dg/attachments.html#mime-types
 * (checked 2026-12-12; 90 entries). SES rejects the whole message too.
 */
export const REFUSED_EXTENSIONS: Record<ProviderName, string[]> = {
  resend: RESEND,
  ses: [".ade", ...RESEND],
};

/**
 * Whether `provider` refuses a message with a file of this name attached,
 * because of its type: decided as `forward` decides it, by the last extension.
 */
export function isRefusedFile(
  filename: string,
  provider: ProviderName,
): boolean {
  return refusedType(filename, REFUSED_EXTENSIONS[provider]);
}
