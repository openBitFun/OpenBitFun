import { effect, mount, signal, Text, View } from "nsh";
import { noteFleetEntryDevice } from "../../src/bridge";
import { mediaScope, useSkinTransfer } from "../../src/ui/skinMedia";

const src = "skin-video:" + "c".repeat(64);

// Drive native player acknowledgements independently, including a player
// which is still loading while its sibling reaches the end of the file.
function Reader(props: { name: string; advance: boolean }) {
  const stream = useSkinTransfer(src);
  const status = signal("idle");
  let offset: number | null = 0;
  async function take(count: number) {
    try {
      while (count-- > 0 && offset !== null) offset = (await stream.next(offset)).nextOffset;
      status.set(offset === null ? "done" : String(offset));
    } catch {
      status.set("error");
    }
  }
  effect(() => { if (props.advance) void take(1); });
  return <View>
    <Text>{props.name + " " + status()}</Text>
    <View role="button" onPress={() => void take(1)}><Text>{"Next " + props.name}</Text></View>
    <View role="button" onPress={() => void take(Infinity)}><Text>{"Finish " + props.name}</Text></View>
  </View>;
}

function Readers() {
  noteFleetEntryDevice("first");
  const first = signal(true);
  const second = signal(true);
  const advance = signal(false);
  const snapshot = signal("");
  return <View>
    <If when={first()}><Reader name="first" advance={advance()} /></If>
    <If when={second()}><Reader name="second" advance={advance()} /></If>
    <View role="button" onPress={() => advance.set(true)}><Text>Next both</Text></View>
    <View role="button" onPress={() => first.set(false)}><Text>Close first</Text></View>
    <View role="button" onPress={() => second.set(false)}><Text>Close second</Text></View>
    <View role="button" onPress={() => {
      const transfer = mediaScope().transfers.get(src);
      snapshot.set(transfer ? transfer.readers.size + " readers " + transfer.parts.size + " retained" : "released");
    }}><Text>Inspect</Text></View>
    <Text>{snapshot()}</Text>
  </View>;
}

mount(Readers);
