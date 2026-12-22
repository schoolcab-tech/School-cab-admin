import { useEffect, useState } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { useToast } from '@/components/ui/use-toast';
import { DashboardLayout } from '@/components/DashboardLayout';
import { PageTitle } from "@/components/layout/PageTitle";
import { SchoolForm } from '@/components/forms/SchoolForm';
import { useSchool, useUpdateSchool } from '@/hooks/useSchools';
import { UpdateSchoolInput } from '@/types/school';
import { Loader2 } from 'lucide-react';
import { useAuth } from '@/contexts/auth-context';

export default function EditSchool() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { toast } = useToast();
  const { isModerator, moderatorId } = useAuth();
  const schoolsBase = isModerator ? '/moderator/schools' : '/schools';
  const { data: school, isLoading, error } = useSchool(id || '');
  const updateSchool = useUpdateSchool();
  const [isSubmitting, setIsSubmitting] = useState(false);

  useEffect(() => {
    if (error) {
      toast({
        title: 'Error',
        description: 'Failed to load school details',
        variant: 'destructive',
      });
      navigate(schoolsBase);
    }
  }, [error, navigate, toast, schoolsBase]);

  useEffect(() => {
    if (!isModerator || !school || moderatorId == null) return;
    if (school.moderatorId !== moderatorId) {
      navigate('/unauthorized', { replace: true });
    }
  }, [isModerator, moderatorId, school, navigate]);

  const handleSubmit = async (data: UpdateSchoolInput) => {
    if (!id) return;
    
    try {
      setIsSubmitting(true);
      await updateSchool.mutateAsync({ id, data });
      
      toast({
        title: 'Success',
        description: 'School updated successfully',
        variant: 'default',
      });
      
      // Redirect to school detail page after a short delay
      setTimeout(() => {
        navigate(`${schoolsBase}/${id}`);
      }, 1000);
    } catch (error) {
      console.error('Error updating school:', error);
      toast({
        title: 'Error',
        description: 'Failed to update school. Please try again.',
        variant: 'destructive',
      });
    } finally {
      setIsSubmitting(false);
    }
  };

  if (isLoading || !school) {
    return (
      <DashboardLayout>
        <div className="flex items-center justify-center h-64">
          <Loader2 className="h-8 w-8 animate-spin text-primary" />
        </div>
      </DashboardLayout>
    );
  }

  return (
    <DashboardLayout>
      <div className="space-y-6">
        <div>
          <PageTitle>Edit school</PageTitle>
          <p className="text-sm text-muted-foreground">
            Update the details of {school.name}.
          </p>
        </div>
        
        <div className="rounded-lg border bg-card p-6">
          <SchoolForm 
            initialData={school}
            onSubmit={handleSubmit} 
            isLoading={isSubmitting}
            isEdit={true}
          />
        </div>
      </div>
    </DashboardLayout>
  );
}
