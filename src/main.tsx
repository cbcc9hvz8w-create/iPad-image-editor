import { createRoot } from "react-dom/client";
import Home from "../app/page";
import "../app/globals.css";

const root = document.getElementById("root");
if (!root) throw new Error("SnapCanvasの起動先が見つかりません");

createRoot(root).render(<Home />);
