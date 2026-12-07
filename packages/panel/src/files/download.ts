import { downloadFile } from "../api/files.ts";
import { problemText } from "../api/problem.ts";
import { toast } from "../ui/Toaster.tsx";

const save = (blob: Blob, name: string) => {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  URL.revokeObjectURL(url);
};

export const downloadAs = async (unit: string, path: string, name: string) => {
  try {
    save(await downloadFile(unit, path), name);
  } catch (error) {
    toast("danger", "Download failed", problemText(error));
  }
};

export const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);
