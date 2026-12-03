import React, { useEffect, useMemo, useRef, useState } from "react";

/**
 * Drop-in searchable replacement for native <select> filter dropdowns.
 * Supports either `options` prop ([{ value, label }] or string[]) or <option> children.
 */
export default function SearchableSelect({
  value,
  onChange,
  options,
  children,
  placeholder = "Search…",
  style,
  className = "",
  disabled = false,
  ariaLabel,
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const wrapRef = useRef(null);
  const inputRef = useRef(null);

  const items = useMemo(() => {
    if (Array.isArray(options)) {
      return options.map((opt) =>
        typeof opt === "string" || typeof opt === "number"
          ? { value: String(opt), label: String(opt) }
          : { value: String(opt.value ?? ""), label: String(opt.label ?? opt.value ?? "") }
      );
    }
    const out = [];
    const visit = (nodes) => {
      React.Children.forEach(nodes, (child) => {
        if (!React.isValidElement(child)) return;
        if (child.type === "optgroup") {
          visit(child.props.children);
          return;
        }
        if (child.type === "option") {
          const text =
            typeof child.props.children === "string" || typeof child.props.children === "number"
              ? String(child.props.children)
              : Array.isArray(child.props.children)
              ? child.props.children.map((c) => (c == null ? "" : String(c))).join("")
              : String(child.props.value ?? "");
          const val = child.props.value !== undefined ? String(child.props.value) : text;
          out.push({ value: val, label: text });
        }
      });
    };
    visit(children);
    return out;
  }, [options, children]);

  const selectedItem = items.find((i) => i.value === String(value ?? "")) || items[0] || { value: "", label: "" };

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter((i) => i.label.toLowerCase().includes(q) || i.value.toLowerCase().includes(q));
  }, [items, query]);

  useEffect(() => {
    if (!open) return;
    const onDocDown = (e) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target)) setOpen(false);
    };
    const onKey = (e) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDocDown);
    document.addEventListener("keydown", onKey);
    const t = setTimeout(() => inputRef.current?.focus(), 0);
    return () => {
      clearTimeout(t);
      document.removeEventListener("mousedown", onDocDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const handleSelect = (val) => {
    setOpen(false);
    setQuery("");
    if (onChange) {
      onChange({ target: { value: val } });
    }
  };

  return (
    <div
      ref={wrapRef}
      className={`searchable-select-wrap ${className}`.trim()}
      style={{ position: "relative", display: "inline-block", minWidth: 130, ...style }}
    >
      <button
        type="button"
        disabled={disabled}
        aria-label={ariaLabel}
        aria-expanded={open}
        onClick={() => {
          if (disabled) return;
          setOpen((v) => !v);
          setQuery("");
        }}
        style={{
          width: "100%",
          minHeight: 36,
          padding: "7px 28px 7px 11px",
          borderRadius: 10,
          border: open ? "1.5px solid #0d7a5f" : "1px solid #d5e0da",
          background: "#ffffff",
          color: "#14261f",
          fontSize: 13,
          fontWeight: 500,
          textAlign: "left",
          cursor: disabled ? "not-allowed" : "pointer",
          whiteSpace: "nowrap",
          overflow: "hidden",
          textOverflow: "ellipsis",
          position: "relative",
          boxShadow: open ? "0 0 0 3px rgba(13,122,95,0.12)" : "none",
          transition: "border-color 0.15s, box-shadow 0.15s",
        }}
      >
        {selectedItem.label || placeholder}
        <span
          aria-hidden="true"
          style={{
            position: "absolute",
            right: 9,
            top: "50%",
            transform: open ? "translateY(-50%) rotate(180deg)" : "translateY(-50%)",
            fontSize: 10,
            color: "#52665e",
            transition: "transform 0.15s",
            pointerEvents: "none",
          }}
        >
          ▼
        </span>
      </button>

      {open && (
        <div
          style={{
            position: "absolute",
            top: "calc(100% + 4px)",
            left: 0,
            minWidth: "100%",
            width: "max-content",
            maxWidth: 320,
            background: "#ffffff",
            border: "1px solid #cfe0d8",
            borderRadius: 12,
            boxShadow: "0 12px 30px rgba(15, 36, 28, 0.16)",
            zIndex: 9999,
            overflow: "hidden",
          }}
        >
          <div style={{ padding: 7, borderBottom: "1px solid #eef3f0", background: "#f8fbf9" }}>
            <input
              ref={inputRef}
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && filtered.length > 0) {
                  e.preventDefault();
                  handleSelect(filtered[0].value);
                }
              }}
              placeholder={placeholder}
              style={{
                width: "100%",
                padding: "6px 9px",
                borderRadius: 8,
                border: "1px solid #cbd9d2",
                fontSize: 12.5,
                outline: "none",
                background: "#ffffff",
                color: "#14261f",
                boxSizing: "border-box",
              }}
            />
          </div>
          <div style={{ maxHeight: 240, overflowY: "auto", padding: "4px 0" }}>
            {filtered.length === 0 ? (
              <div style={{ padding: "10px 12px", fontSize: 12, color: "#6b7f76", textAlign: "center" }}>
                No matches found
              </div>
            ) : (
              filtered.map((item) => {
                const isActive = item.value === selectedItem.value;
                return (
                  <button
                    key={`${item.value}::${item.label}`}
                    type="button"
                    onClick={() => handleSelect(item.value)}
                    style={{
                      display: "block",
                      width: "100%",
                      textAlign: "left",
                      padding: "7px 12px",
                      border: "none",
                      background: isActive ? "#0d7a5f" : "transparent",
                      color: isActive ? "#ffffff" : "#162a22",
                      fontSize: 13,
                      fontWeight: isActive ? 600 : 400,
                      cursor: "pointer",
                      whiteSpace: "nowrap",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                    }}
                    onMouseEnter={(e) => {
                      if (!isActive) e.currentTarget.style.background = "#edf7f2";
                    }}
                    onMouseLeave={(e) => {
                      if (!isActive) e.currentTarget.style.background = "transparent";
                    }}
                  >
                    {item.label}
                  </button>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
}
