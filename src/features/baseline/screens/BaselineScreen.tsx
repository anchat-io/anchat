import { useEncryptionSetup } from "@/providers/EncryptionSetupContext";
import { useAuthService } from "@/services/auth";
import { LoadingSpinner } from "@/ui/LoadingSpinner";
import { Redirect } from "expo-router";

export default function BaselineScreen() {
  const { authStatus, isLoading } = useAuthService();
  const { needsRecovery } = useEncryptionSetup();

  // Show loading while checking auth state
  if (isLoading) {
    return <LoadingSpinner message="Loading AnChat..." />;
  }

  // Redirect based on auth state
  const isAuthenticated = authStatus === "authenticated";

  // If authenticated but needs recovery, redirect to login (which shows verify-recovery step)
  // This handles the case where app restarts with missing seed
  if (isAuthenticated && needsRecovery) {
    return <Redirect href="/login" />;
  }

  const redirectPath = (isAuthenticated ? "/(tabs)" : "/login") as "/login" | "/(tabs)";

  return <Redirect href={redirectPath} />;
}
