import * as React from "react";

/**
 * Holds the newest value for callbacks that outlive a render (map handlers,
 * popstate listeners). Written in an insertion effect so it is current before
 * any layout effect or event handler of the same commit runs, without writing
 * a ref during render.
 */
export function useLatest<T>(value: T): React.RefObject<T> {
  const ref = React.useRef(value);
  React.useInsertionEffect(() => {
    ref.current = value;
  });
  return ref;
}
