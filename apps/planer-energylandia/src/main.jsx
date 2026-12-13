import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.jsx";
import { startAppUpdateChecks } from "./appUpdate.js";
import { restoreProgress } from "./visitProgress.js";
import "./styles.css";

startAppUpdateChecks();

function ReadySignal() {
  React.useLayoutEffect(() => {
    if (location.protocol !== "capacitor:" || !document.querySelector("#root main")) return;
    window.webkit?.messageHandlers?.pogodaParkReady?.postMessage(new URLSearchParams(location.search).get("open") || "");
  }, []);
  return null;
}

restoreProgress().then(() => {
  createRoot(document.getElementById("root")).render(
    <React.StrictMode>
      <App />
      <ReadySignal />
    </React.StrictMode>,
  );
});
