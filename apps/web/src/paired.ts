import { mount } from "svelte";
import PairedReview from "./views/pilot/PairedReview.svelte";
import "./styles/base.css";

mount(PairedReview, {
  target: document.querySelector("main")!,
  props: JSON.parse(document.getElementById("packet")!.textContent!),
});
