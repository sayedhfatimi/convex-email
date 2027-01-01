import { vi } from "vitest";

const TOKEN = "[!#$%&'*+.^_`|~0-9A-Za-z-]";
const READABLE = new RegExp(
  `^${TOKEN}+/${TOKEN}*(?:; *${TOKEN}+=(?:${TOKEN}*|"[^"\\\\]+"))*(?:; *)?$`,
);

/**
 * From now on a file is refused as Convex refuses it. convex-test stores one of
 * any type, where Convex answers `mime parse error` to one that it can't read.
 * So this check stands in for Convex's: it was written after what a backend
 * answered to some 70 types. `also` is for files refused for another reason.
 */
export function refuseFilesAsConvexDoes(
  also: (file: Blob) => boolean = () => false,
) {
  type Call = (op: string, args: { blob: Blob }) => unknown;
  const { Convex: convex } = globalThis as unknown as {
    Convex: { readonly jsSyscall: unknown };
  };
  const real = Object.getOwnPropertyDescriptor(convex, "jsSyscall")?.get;
  return vi.spyOn(convex, "jsSyscall", "get").mockImplementation(() => {
    const call = real?.call(convex) as Call;
    return async (op: string, args: { blob: Blob }) => {
      if (op === "storage/storeBlob") {
        const { type } = args.blob;
        if (type !== "" && !READABLE.test(type)) {
          throw new Error(`mime parse error: ${type.slice(0, 50)}`);
        }
        if (also(args.blob)) throw new Error("no room for this file");
      }
      return await call(op, args);
    };
  });
}
