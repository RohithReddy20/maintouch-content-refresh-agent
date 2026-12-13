import { mount } from "svelte";
import SampleReview from "./views/onboarding/SampleReview.svelte";
import "./styles/base.css";

mount(SampleReview, { target: document.querySelector("main")! });
