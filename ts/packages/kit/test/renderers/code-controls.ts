import { CodeBlock, CodeChips, CodeEditor, Diagram } from "../../src/code.ts";
import { PasswordInput } from "../../src/password.ts";
import { PushListener } from "../../src/push.ts";
import { SecretRefInput } from "../../src/secretref.ts";
import { simple, type Renderer } from "../fixture.ts";

export const renderers: Readonly<Record<string, Renderer>> = {
  "code-chips": simple(CodeChips),
  "code-block": simple(CodeBlock),
  "code-editor": simple(CodeEditor),
  diagram: simple(Diagram),
  "password-input": simple(PasswordInput),
  "push-listener": simple(PushListener),
  "secret-ref-input": simple(SecretRefInput),
};
