import { panelDialog } from "./panelDialog.ts";
import { ruleHarness } from "./ruleHarness.ts";

const rule = ruleHarness(panelDialog, { filename: "fixture.tsx" });
rule.invalid(
  "catches a second way out beside an action",
  "<><Button onClick={onClose}>Keep editing</Button><Button onClick={save}>Save</Button></>",
  [/DialogCancel/u],
);
rule.invalid(
  "sees through a condition",
  "<div>{no ? <DialogCancel onClick={onClose} /> : <Button onClick={onClose}>{no}</Button>}<Button onClick={save} /></div>",
);
rule.invalid(
  "sees an action that comes and goes",
  "<><Button onClick={close} />{ok && <GatedButton />}</>",
);
rule.invalid(
  "catches a surface that follows a value",
  '<Dialog side={phone ? "center" : "right"} />',
  [/one side/u],
);
rule.valid(
  "permits a lone button that closes",
  "<Dialog footer={<Button onClick={onClose}>Done</Button>} />",
);
rule.valid(
  "permits a lone button beside words",
  "<div><p>Saved</p><Button onClick={onClose}>Close</Button></div>",
);
rule.valid("permits an answer", "<><GatedButton /><Button onClick={onClose}>Done</Button></>");
rule.valid(
  "permits the shared way out",
  "<><DialogCancel onClick={onClose} /><Button onClick={save} /></>",
);
rule.valid(
  "permits a pane's close glyph",
  '<><Button onClick={undo} /><Button size="icon" aria-label="Close" onClick={onClose} /></>',
);
rule.valid("permits a side handed down", '<Dialog side={side} title="Edit" />');
