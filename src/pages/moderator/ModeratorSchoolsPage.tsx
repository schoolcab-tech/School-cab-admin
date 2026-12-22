import { DashboardLayout } from "@/components/DashboardLayout";
import { PageTitle } from "@/components/layout/PageTitle";
import { SchoolsTable } from "@/components/tables/SchoolsTable";
import { useAuth } from "@/contexts/auth-context";
import { useNavigate } from "react-router-dom";

export default function ModeratorSchoolsPage() {
  const navigate = useNavigate();
  const { moderatorId } = useAuth();

  return (
    <DashboardLayout>
      <div className="space-y-6">
        <div>
          <PageTitle
            help="Add and edit schools you operate. New schools are automatically linked to your account."
          >
            Your schools
          </PageTitle>
        </div>
        <SchoolsTable
          moderatorId={moderatorId ?? undefined}
          allowDelete={false}
          allowBulkUpload={false}
          onAddSchool={() => navigate("/moderator/schools/new")}
          onViewSchool={(id) => navigate(`/moderator/schools/${id}`)}
          onEditSchool={(id) => navigate(`/moderator/schools/${id}/edit`)}
        />
      </div>
    </DashboardLayout>
  );
}
