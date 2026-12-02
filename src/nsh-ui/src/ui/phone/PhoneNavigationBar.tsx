import { Text, View, type JSX } from "nsh";
import { layout, palette, space, textStyle } from "../../theme";
import { PhoneMaterial } from "./PhoneMaterial";

interface PhoneNavigationBarProps {
  title: string;
  large?: boolean;
  leading?: JSX.Element;
  trailing?: JSX.Element;
  accessibilityLabel?: string;
}

/** Shared phone navigation chrome with an iOS-style large-title state. */
export function PhoneNavigationBar(props: PhoneNavigationBarProps): JSX.Element {
  const large = Boolean(props.large);
  return (
    <PhoneMaterial
      tone="chrome"
      accessibilityLabel={props.accessibilityLabel}
      style={{
        minHeight: large ? layout.phoneLargeTitleBarHeight : layout.phoneTopBarHeight,
        flexShrink: 0,
        paddingHorizontal: space.sm,
        paddingTop: large ? space.sm : 0,
        paddingBottom: large ? space.sm : 0,
        gap: large ? space.xs : 0,
      }}
    >
      <View
        style={{
          height: layout.phoneTopBarHeight,
          flexDirection: "row",
          alignItems: "center",
          gap: space.xs,
        }}
      >
        <View style={{ minWidth: layout.touchTarget, flex: large ? 0 : 1, alignItems: "flex-start", flexShrink: 0 }}>
          {props.leading}
        </View>
        <If when={!large}>
          <Text
            role="header"
            style={{
              ...textStyle("prose"),
              fontWeight: "600",
              flex: 1,
              minWidth: 0,
              textAlign: "center",
              numberOfLines: 1,
              textOverflow: "ellipsis",
            }}
          >
            {props.title}
          </Text>
        </If>
        <View style={{ minWidth: large ? layout.touchTarget : layout.touchTarget, flex: large ? 1 : 1, alignItems: "flex-end", flexShrink: 0 }}>
          {props.trailing}
        </View>
      </View>
      <If when={large}>
        <Text
          role="header"
          style={{
            ...textStyle("display"),
            fontWeight: "600",
            alignSelf: "flex-start",
            paddingHorizontal: space.xs,
            numberOfLines: 1,
            textOverflow: "ellipsis",
          }}
        >
          {props.title}
        </Text>
      </If>
    </PhoneMaterial>
  );
}
