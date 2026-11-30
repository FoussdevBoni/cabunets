// src/pages/public/LandingPage.tsx


import RegisterPage from "../auth/RegisterPage";
import { RedirectIfAuthenticated } from "../../wrappers/RedirectIfAuthenticated";

export default function LandingPage() {
  return (
    <RedirectIfAuthenticated>
      <RegisterPage welcome />
    </RedirectIfAuthenticated>
  );
}
