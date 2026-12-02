import { View } from "nsh";
import { GenUIApplication } from "../genui/GenUIView";
import { space } from "../theme";
import { LegacyFigure } from "./LegacyFigure";
import { NativeFigure } from "./NativeFigure";
import { readFigure } from "./figureSpec";

/** Mounted for one sealed revision of a figure in its owning session. */
export function FigureFrame(props: {
  figureKey: string;
  source: string;
  title: string;
  onFollowUp: (message: string) => boolean;
  onRegenerate: () => void;
}) {
  const parts = readFigure(props.source);
  return <View style={{ gap: space.sm }}>{parts.map((part, index) => {
    const key = `visualize:${props.figureKey}:${index}`;
    if (part.kind === "openui") return <GenUIApplication doc={part.doc} cardId={key} stateKey={key}
      submit={async message => props.onFollowUp(message)} onRegenerate={props.onRegenerate} />;
    if (part.kind === "native") return <NativeFigure figureKey={props.figureKey} figures={[part.figure]} onFollowUp={props.onFollowUp} />;
    return <LegacyFigure title={parts.length === 1 ? props.title : undefined} text={part.text} onRegenerate={props.onRegenerate} />;
  })}</View>;
}
