import { Component, type ComponentPropsWithoutRef } from "react";

export function isAtLogEnd(element: HTMLDivElement): boolean {
  return element.scrollHeight - element.clientHeight - element.scrollTop <= 3;
}

interface LogViewportProps extends ComponentPropsWithoutRef<"div"> {
  follow: boolean;
  firstSequence?: number;
  viewKey: string;
  viewportRef: (element: HTMLDivElement | null) => void;
}

type ScrollSnapshot = "end" | { row: Element; offset: number } | null;

function firstVisibleChild(parent: Element, top: number): Element | undefined {
  const children = parent.children;
  let left = 0;
  let right = children.length;
  while (left < right) {
    const middle = Math.floor((left + right) / 2);
    if (children[middle].getBoundingClientRect().bottom <= top) left = middle + 1;
    else right = middle;
  }
  return children[left];
}

export class LogViewport extends Component<LogViewportProps> {
  private element: HTMLDivElement | null = null;

  private setElement = (element: HTMLDivElement | null) => {
    this.element = element;
    this.props.viewportRef(element);
  };

  componentDidMount() {
    if (this.element?.clientHeight && this.props.follow) this.element.scrollTop = this.element.scrollHeight;
  }

  getSnapshotBeforeUpdate(previous: LogViewportProps): ScrollSnapshot {
    const element = this.element;
    if (!element) return null;
    // 在替换日志行前读取实际位置，滚动事件可能还没来得及更新跟随状态。
    if (this.props.follow && (!previous.follow || !element.clientHeight || isAtLogEnd(element))) return "end";
    const { firstSequence, viewKey } = this.props;
    if (!element.clientHeight || viewKey !== previous.viewKey || firstSequence === undefined
      || previous.firstSequence === undefined || firstSequence <= previous.firstSequence) return null;

    const output = element.firstElementChild;
    if (!output) return null;
    const top = element.getBoundingClientRect().top;
    const child = firstVisibleChild(output, top);
    const row = child?.hasAttribute("data-log-block") ? firstVisibleChild(child, top) ?? child : child;
    return row ? { row, offset: row.getBoundingClientRect().top - top } : null;
  }

  componentDidUpdate(_previous: LogViewportProps, _state: unknown, snapshot: ScrollSnapshot) {
    const element = this.element;
    if (!snapshot || !element?.clientHeight) return;
    if (snapshot === "end") {
      element.scrollTop = element.scrollHeight;
    } else if (element.contains(snapshot.row)) {
      const offset = snapshot.row.getBoundingClientRect().top - element.getBoundingClientRect().top;
      element.scrollTop += offset - snapshot.offset;
    } else {
      // 正在看的行已淘汰时，从仍可查看的最旧日志开始。
      element.scrollTop = 0;
    }
  }

  render() {
    const { follow, firstSequence, viewKey, viewportRef, style, ...props } = this.props;
    return <div {...props} ref={this.setElement} style={{ ...style, overflowAnchor: "none" }} />;
  }
}
